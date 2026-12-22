package net.zdybanka.app;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.SystemClock;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.Log;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.FileWriter;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Вузол Здибанки на самому телефоні: той самий сервер, що й на ноутбуці, — Node.js, зібраний під Android
 * (mobile/scripts/build-node-android.sh), запущений окремим процесом. У телефона своя база й свій журнал;
 * з іншими пристроями людини й з друзями він обмінюється так само, як ноутбук.
 *
 * Node лежить серед бібліотек застосунку (lib/<abi>/libnode.so — звідти Android дозволяє запускати файли),
 * сервер і веб-клієнт — в assets/zdybanka.zip; розпаковуються при першому запуску й після оновлення застосунку.
 */
public final class LocalNode {
    public static final int PORT = 3000;
    private static final String TAG = "ZdybankaNode";
    private static final long LOG_LIMIT = 1 << 20; // журнал вузла — не більше 1 МБ, далі з початку

    // Усі переходи під одним монітором. Після швидкого повернення чекаємо, поки
    // попередній процес звільнить порт, і запускаємо наступний у тому самому потоці.
    private static Thread thread;
    private static Process process;
    private static boolean visible;
    private static int generation;
    private static WifiManager.MulticastLock multicast;
    private static ConnectivityManager cm;
    private static ConnectivityManager.NetworkCallback netWatch;
    // Що сталося з запуском — для екрана запуску (www/), коли вузол не відповідає: людина бачить причину й може надіслати звіт
    private static volatile String failure = "";
    private static volatile int exitCode = -1;
    private static volatile int exits;
    private static volatile boolean gaveUp;

    private LocalNode() {}

    /** Запустити вузол, якщо він ще не працює (повторний виклик нічого не робить). */
    public static synchronized void start(Context context) {
        visible = true;
        if (thread != null) return;
        gaveUp = false;
        Context ctx = context.getApplicationContext();
        thread = new Thread(() -> loop(ctx), "zdybanka-node");
        thread.start();
    }

    /** Приховано вікно — припинити обмін навіть під час розпакування чи повторного запуску. */
    public static synchronized void stop() {
        visible = false;
        generation++;
        LocalNode.class.notifyAll();
        if (process != null) process.destroy();
        releaseNetwork();
    }

    private static void releaseNetwork() {
        if (multicast != null && multicast.isHeld()) multicast.release();
        multicast = null;
        if (netWatch != null && cm != null) {
            try {
                cm.unregisterNetworkCallback(netWatch);
            } catch (RuntimeException ignored) {}
        }
        netWatch = null;
    }

    /**
     * Як телефон зараз у мережі — у файл, який читає вузол (HOST_NETWORK; telegram.js): wifi — безлімітна мережа,
     * mobile — лімітна (мобільний інтернет чи роздача з іншого телефона), none — мережі немає.
     * Новини з Telegram через мобільний інтернет завантажуються, лише якщо людина дозволила це в налаштуваннях.
     */
    private static synchronized void watchNetwork(Context ctx, File file) {
        if (netWatch != null) return;
        cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
        if (cm == null) return;
        writeNetwork(file, describe(cm.getNetworkCapabilities(cm.getActiveNetwork())));
        netWatch = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) {
                writeNetwork(file, describe(caps));
            }

            @Override
            public void onLost(Network network) {
                writeNetwork(file, "none");
            }
        };
        try {
            cm.registerDefaultNetworkCallback(netWatch);
        } catch (RuntimeException e) {
            Log.w(TAG, "не вдалося стежити за мережею: " + e);
            netWatch = null;
        }
    }

    private static String describe(NetworkCapabilities caps) {
        if (caps == null || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) return "none";
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) ? "wifi" : "mobile";
    }

    private static void writeNetwork(File file, String state) {
        File tmp = new File(file.getPath() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(state.getBytes(StandardCharsets.UTF_8));
        } catch (IOException e) {
            return;
        }
        if (!tmp.renameTo(file)) tmp.delete();
    }

    /** Вузол упав — перезапустити; якщо падає одразу після запуску тричі поспіль, більше не пробувати. */
    private static void loop(Context ctx) {
        int quick = 0;
        while (true) {
            int attempt;
            synchronized (LocalNode.class) {
                if (!visible || quick >= 3) {
                    gaveUp = visible;
                    releaseNetwork();
                    thread = null;
                    return;
                }
                attempt = generation;
            }
            long started = SystemClock.elapsedRealtime();
            try {
                exitCode = run(ctx, attempt);
            } catch (Exception e) {
                Log.e(TAG, "не вдалося запустити вузол", e);
                failure = String.valueOf(e);
            }
            synchronized (LocalNode.class) {
                process = null;
                if (attempt == generation) {
                    exits++;
                    quick = SystemClock.elapsedRealtime() - started < 15000 ? quick + 1 : 0;
                    if (quick < 3) {
                        try { LocalNode.class.wait(3000); } catch (InterruptedException ignored) {}
                    }
                }
                if (attempt != generation) quick = 0;
            }
        }
    }

    /**
     * Стан запуску для екрана запуску (window.ZdybankaNode.report): чи працює вузол, чим завершився востаннє
     * (код понад 128 — сигнал: 132 — процесор не знає інструкції, 139 — звернення до чужої пам'яті), кінець журналу
     * й що за телефон. Людина копіює це й надсилає — так видно, чому саме на її телефоні не запускається.
     */
    public static synchronized String report(Context ctx) {
        JSONObject o = new JSONObject();
        try {
            o.put("running", thread != null && thread.isAlive() && alive(process));
            o.put("gave_up", gaveUp);
            o.put("exits", exits);
            o.put("code", exitCode);
            o.put("error", failure);
            o.put("device", Build.MANUFACTURER + " " + Build.MODEL);
            o.put("android", Build.VERSION.RELEASE + " (API " + Build.VERSION.SDK_INT + ")");
            o.put("abi", TextUtils.join(", ", Build.SUPPORTED_ABIS));
            File node = new File(ctx.getApplicationInfo().nativeLibraryDir, "libnode.so");
            o.put("node", node.exists() ? node.length() : -1);
            o.put("log", tail(new File(ctx.getFilesDir(), "node.log"), 3000));
        } catch (Exception e) {
            return "{}";
        }
        return o.toString();
    }

    private static boolean alive(Process p) { // Process.isAlive — лише з Android 8
        if (p == null) return false;
        try {
            p.exitValue();
            return false;
        } catch (IllegalThreadStateException e) {
            return true;
        }
    }

    private static String tail(File f, int max) {
        try (RandomAccessFile r = new RandomAccessFile(f, "r")) {
            long from = Math.max(0, r.length() - max);
            byte[] buf = new byte[(int) (r.length() - from)];
            r.seek(from);
            r.readFully(buf);
            return new String(buf, StandardCharsets.UTF_8);
        } catch (IOException e) {
            return "";
        }
    }

    private static int run(Context ctx, int attempt) throws Exception {
        File appDir = new File(ctx.getFilesDir(), "app");
        unpack(ctx, appDir);
        File data = new File(ctx.getFilesDir(), "data");
        data.mkdirs();
        File network = new File(ctx.getFilesDir(), "network");
        File node = new File(ctx.getApplicationInfo().nativeLibraryDir, "libnode.so");
        ProcessBuilder pb = new ProcessBuilder(node.getAbsolutePath(), "server/index.js");
        pb.directory(appDir);
        Map<String, String> env = pb.environment();
        env.put("PORT", String.valueOf(PORT));
        env.put("HOST", "0.0.0.0"); // друзі й свої пристрої в тій самій мережі мають до нього дістатися
        env.put("DATA_DIR", data.getAbsolutePath());
        env.put("DEVICE_NAME", deviceName(ctx));
        env.put("ZDYBANKA_LANG", "uk".equals(Locale.getDefault().getLanguage()) ? "uk" : "en"); // журнал і фонова робота
        env.put("HOME", ctx.getFilesDir().getAbsolutePath());
        env.put("TMPDIR", ctx.getCacheDir().getAbsolutePath());
        // ffmpeg (mobile/scripts/build-ffmpeg-android.sh) лежить поруч із Node: libffmpeg.so, libffprobe.so і його
        // бібліотеки libavcodec.so та інші, які він шукає через LD_LIBRARY_PATH. Є ffmpeg — телефон, як і комп’ютер,
        // грає AVI й MKV, робить обкладинки й стискає відео; немає (застосунок зібрано без нього) — нічого не стискає.
        String libs = ctx.getApplicationInfo().nativeLibraryDir;
        File ffmpeg = new File(libs, "libffmpeg.so");
        if (ffmpeg.exists()) {
            env.put("FFMPEG_PATH", ffmpeg.getAbsolutePath());
            env.put("FFPROBE_PATH", new File(libs, "libffprobe.so").getAbsolutePath());
            env.put("LD_LIBRARY_PATH", libs);
        } else {
            env.put("MEDIA_COMPRESS", "0");
        }
        env.put("P2P_SPACE_GB", "2"); // типова межа місця під чуже на телефоні; змінюється в «Поруч»
        env.put("REGISTRATION", "closed"); // телефон особистий: хтось інший у мережі не зареєструється на ньому сам
        env.put("HOST_ACTIVITY", "1"); // закритий stdin означає, що Android завершив застосунок
        env.put("HOST_RESTART", "1"); // вузол, що вийшов, запускається знову: так власник очищає профіль
        env.put("HOST_NETWORK", network.getAbsolutePath()); // Wi‑Fi чи мобільний інтернет — для новин з Telegram
        pb.redirectErrorStream(true);
        Process p;
        synchronized (LocalNode.class) {
            if (!visible || attempt != generation) return 0;
            // пошук сусідів (mDNS): без цього Android відкидає широкомовні пакети Wi-Fi
            WifiManager wifi = (WifiManager) ctx.getSystemService(Context.WIFI_SERVICE);
            if (wifi != null && multicast == null) {
                multicast = wifi.createMulticastLock("zdybanka");
                multicast.setReferenceCounted(false);
                multicast.acquire();
            }
            watchNetwork(ctx, network);
            process = p = pb.start();
        }
        Log.i(TAG, "вузол запущено на порту " + PORT);
        readOutput(p.getInputStream(), new File(ctx.getFilesDir(), "node.log"));
        int code = p.waitFor();
        Log.w(TAG, "вузол зупинився з кодом " + code + "; журнал — files/node.log");
        return code;
    }

    /** Вивід вузла — у журнал files/node.log. */
    private static void readOutput(InputStream in, File logFile) {
        Writer log = null;
        try (BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            log = new FileWriter(logFile, false);
            long written = 0;
            String line;
            while ((line = r.readLine()) != null) {
                if (written > LOG_LIMIT) { // почати журнал заново
                    log.close();
                    log = new FileWriter(logFile, false);
                    written = 0;
                }
                log.write(line);
                log.write('\n');
                log.flush();
                written += line.length() + 1;
            }
        } catch (IOException e) {
            Log.w(TAG, "вивід вузла: " + e.getMessage());
        } finally {
            if (log != null) {
                try {
                    log.close();
                } catch (IOException ignored) {
                }
            }
        }
    }

    /** Розпакувати сервер і веб-клієнт, якщо в застосунку новіша версія, ніж уже розпакована. */
    private static void unpack(Context ctx, File dir) throws IOException {
        String version = read(ctx.getAssets().open("zdybanka.version")).trim();
        File stamp = new File(dir, ".version");
        if (stamp.exists() && read(new FileInputStream(stamp)).trim().equals(version)) return;
        deleteTree(dir);
        if (!dir.mkdirs()) throw new IOException("не вдалося створити " + dir);
        String root = dir.getCanonicalPath() + File.separator;
        byte[] buf = new byte[1 << 16];
        try (ZipInputStream zip = new ZipInputStream(new BufferedInputStream(ctx.getAssets().open("zdybanka.zip")))) {
            ZipEntry e;
            while ((e = zip.getNextEntry()) != null) {
                File out = new File(dir, e.getName());
                if (!out.getCanonicalPath().startsWith(root)) throw new IOException("дивний шлях в архіві: " + e.getName());
                if (e.isDirectory()) {
                    out.mkdirs();
                    continue;
                }
                out.getParentFile().mkdirs();
                try (OutputStream os = new FileOutputStream(out)) {
                    int n;
                    while ((n = zip.read(buf)) > 0) os.write(buf, 0, n);
                }
            }
        }
        try (Writer w = new FileWriter(stamp)) {
            w.write(version);
        }
        Log.i(TAG, "сервер розпаковано: " + version);
    }

    /** Назва телефона для друзів: та, що в налаштуваннях («Про телефон»), або модель. */
    private static String deviceName(Context ctx) {
        String name = null;
        if (Build.VERSION.SDK_INT >= 25) {
            try {
                name = Settings.Global.getString(ctx.getContentResolver(), Settings.Global.DEVICE_NAME);
            } catch (Exception ignored) {
            }
        }
        if (name == null || name.trim().isEmpty()) name = Build.MANUFACTURER + " " + Build.MODEL;
        return name.trim();
    }

    private static String read(InputStream in) throws IOException {
        try (InputStream s = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = s.read(buf)) > 0) out.write(buf, 0, n);
            return out.toString(StandardCharsets.UTF_8.name());
        }
    }

    private static void deleteTree(File f) {
        File[] list = f.listFiles();
        if (list != null) for (File c : list) deleteTree(c);
        f.delete();
    }
}
