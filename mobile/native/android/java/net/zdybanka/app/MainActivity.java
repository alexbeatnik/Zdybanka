package net.zdybanka.app;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.view.Window;
import android.webkit.JavascriptInterface;

import org.json.JSONException;
import org.json.JSONObject;

import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.ContextCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;

/** Спершу запускаємо вузол на телефоні; екран застосунку (www/) дочекається його й відкриє. */
public class MainActivity extends BridgeActivity {
    private boolean visible;
    // Попередня версія (до перейменування застосунку): ставилася окремо від цієї й тримає той самий порт вузла
    private static final String OLD_PACKAGE = "net.freetter.app";

    // папка з телефона для «Відео й музики з диска» (PhoneFolders): спершу дозвіл читати музику чи відео, потім вибір папки
    private String folderKind = "audio";
    private final ActivityResultLauncher<String[]> askMedia = registerForActivityResult(
        new ActivityResultContracts.RequestMultiplePermissions(), granted -> {
            if (hasMedia(folderKind)) pickTree();
            else folderResult(null, "denied");
        });
    private final ActivityResultLauncher<Uri> pickFolder = registerForActivityResult(
        new ActivityResultContracts.OpenDocumentTree(), uri -> {
            if (uri == null) {
                folderResult(null, "cancel");
                return;
            }
            String path = PhoneFolders.pathOf(uri);
            folderResult(path, path == null ? "unsupported" : null);
        });

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // сторінка сама каже, якого кольору рядок стану й смуга жестів: як її верхня смуга й нижнє меню (у темній темі — темні)
        getBridge().getWebView().addJavascriptInterface(new Bars(), "ZdybankaBars");
        getBridge().getWebView().addJavascriptInterface(new OldVersion(), "ZdybankaOld");
        getBridge().getWebView().addJavascriptInterface(new NodeState(), "ZdybankaNode");
        getBridge().getWebView().addJavascriptInterface(new Folders(), "ZdybankaFolders");
    }

    @Override
    public void onStart() {
        super.onStart();
        visible = true;
        LocalNode.start(this);
    }

    @Override
    public void onStop() {
        visible = false;
        LocalNode.stop();
        super.onStop();
    }

    /** Екран запуску (www/), коли вузол не відповідає: чому (window.ZdybankaNode.report) і «Спробувати ще раз» (retry). */
    private final class NodeState {
        @JavascriptInterface
        public String report() {
            return LocalNode.report(MainActivity.this);
        }

        @JavascriptInterface
        public void retry() {
            runOnUiThread(() -> { if (visible) LocalNode.start(MainActivity.this); });
        }
    }

    /** Екран запуску (www/) бачить, що порт вузла тримає попередня версія, і просить її видалити (window.ZdybankaOld.remove). */
    private final class OldVersion {
        @JavascriptInterface
        public void remove() {
            runOnUiThread(() -> {
                Uri pkg = Uri.parse("package:" + OLD_PACKAGE);
                try {
                    startActivity(new Intent(Intent.ACTION_DELETE, pkg));
                } catch (ActivityNotFoundException | SecurityException e) {
                    // система не дала запитати — сторінка застосунку в налаштуваннях, там кнопка «Видалити»
                    try {
                        startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkg));
                    } catch (ActivityNotFoundException ignored) {
                    }
                }
            });
        }
    }

    /**
     * «Додати папку з телефона» в адмініструванні (window.ZdybankaFolders.pick('audio' | 'video' | 'photo')). Відповідь —
     * window.zdFolderPicked({ kind, path, error }): error — cancel, denied (немає дозволу), unsupported (не та папка).
     */
    private final class Folders {
        @JavascriptInterface
        public void pick(String kind) {
            runOnUiThread(() -> {
                folderKind = "video".equals(kind) || "photo".equals(kind) ? kind : "audio";
                if (hasMedia(folderKind)) pickTree();
                else askMedia.launch(PhoneFolders.permissions(folderKind));
            });
        }

        /** Дозвіл не дали — сторінка застосунку в налаштуваннях, там «Дозволи». */
        @JavascriptInterface
        public void settings() {
            runOnUiThread(() -> {
                try {
                    startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName())));
                } catch (ActivityNotFoundException ignored) {
                }
            });
        }
    }

    private boolean hasMedia(String kind) {
        for (String p : PhoneFolders.permissions(kind)) {
            if (ContextCompat.checkSelfPermission(this, p) != PackageManager.PERMISSION_GRANTED) return false;
        }
        return true;
    }

    private void pickTree() {
        try {
            pickFolder.launch(PhoneFolders.startAt(folderKind));
        } catch (ActivityNotFoundException e) {
            folderResult(null, "unsupported");
        }
    }

    private void folderResult(String path, String error) {
        JSONObject o = new JSONObject();
        try {
            o.put("kind", folderKind);
            o.put("path", path == null ? "" : path);
            o.put("error", error == null ? "" : error);
        } catch (JSONException ignored) {
        }
        getBridge().getWebView().evaluateJavascript("window.zdFolderPicked && window.zdFolderPicked(" + o + ")", null);
    }

    /** Кольори системних панелей від сторінки (window.ZdybankaBars.set). */
    private final class Bars {
        @JavascriptInterface
        public void set(String top, String bottom, boolean darkTop, boolean darkBottom) {
            final int t;
            final int b;
            try {
                t = Color.parseColor(top);
                b = Color.parseColor(bottom);
            } catch (IllegalArgumentException e) {
                return;
            }
            runOnUiThread(() -> {
                Window w = getWindow();
                w.setStatusBarColor(t);
                w.setNavigationBarColor(b);
                if (Build.VERSION.SDK_INT >= 29) w.setNavigationBarContrastEnforced(false); // без напівпрозорої підкладки
                WindowInsetsControllerCompat c = WindowCompat.getInsetsController(w, w.getDecorView());
                c.setAppearanceLightStatusBars(!darkTop);
                c.setAppearanceLightNavigationBars(!darkBottom);
            });
        }
    }
}
