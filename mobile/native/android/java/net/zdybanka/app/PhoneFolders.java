package net.zdybanka.app;

import android.Manifest;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.DocumentsContract;

/**
 * Папка з телефона для «Відео й музики з диска». Людина обирає її в системному вікні вибору папки, а вузол читає її
 * як звичайну теку за шляхом (/storage/emulated/0/Music) — з дозволом застосунку читати музику чи відео: вузол
 * працює під тим самим користувачем Android, що й застосунок.
 */
final class PhoneFolders {
    private static final String STORAGE = "com.android.externalstorage.documents";
    private static final String DOWNLOADS = "com.android.providers.downloads.documents";

    private PhoneFolders() {
    }

    /** Дозволи, без яких вузол не побачить файлів у папці: kind — audio (музика) чи video (відео). */
    static String[] permissions(String kind) {
        if (Build.VERSION.SDK_INT >= 33) {
            return new String[] { "video".equals(kind) ? Manifest.permission.READ_MEDIA_VIDEO
                : "photo".equals(kind) ? Manifest.permission.READ_MEDIA_IMAGES : Manifest.permission.READ_MEDIA_AUDIO };
        }
        return new String[] { Manifest.permission.READ_EXTERNAL_STORAGE };
    }

    /** Де вікно вибору відкриється спершу: «Музика», «Фільми» чи DCIM (знімки камери) в пам’яті телефона (Android 8+). */
    static Uri startAt(String kind) {
        if (Build.VERSION.SDK_INT < 26) return null;
        String dir = "video".equals(kind) ? Environment.DIRECTORY_MOVIES
            : "photo".equals(kind) ? Environment.DIRECTORY_DCIM : Environment.DIRECTORY_MUSIC;
        return DocumentsContract.buildDocumentUri(STORAGE, "primary:" + dir);
    }

    /** Обрана папка (content://…/tree/primary%3AMusic) → шлях на телефоні; null — така папка не з пам’яті чи SD-картки. */
    static String pathOf(Uri tree) {
        String id;
        try {
            id = DocumentsContract.getTreeDocumentId(tree);
        } catch (IllegalArgumentException e) {
            return null;
        }
        if (id == null) return null;
        if (id.startsWith("raw:")) return id.substring(4);
        String authority = tree.getAuthority();
        if (DOWNLOADS.equals(authority)) {
            return "downloads".equals(id) ? Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS).getPath() : null;
        }
        if (!STORAGE.equals(authority)) return null;
        int colon = id.indexOf(':');
        String volume = colon < 0 ? id : id.substring(0, colon);
        String rel = colon < 0 ? "" : id.substring(colon + 1);
        String base;
        if ("primary".equalsIgnoreCase(volume)) base = Environment.getExternalStorageDirectory().getPath();
        else if ("home".equalsIgnoreCase(volume)) base = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOCUMENTS).getPath();
        else base = "/storage/" + volume; // SD-картка чи USB-диск: /storage/1234-ABCD
        while (rel.endsWith("/")) rel = rel.substring(0, rel.length() - 1);
        return rel.isEmpty() ? base : base + "/" + rel;
    }
}
