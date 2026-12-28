package app.ledgersnap;

import android.content.Context;
import android.content.SharedPreferences;

final class Prefs {
    private static SharedPreferences of(Context c) {
        return c.getSharedPreferences("ledger", Context.MODE_PRIVATE);
    }

    static String host(Context c) {
        return of(c).getString("host", null);
    }

    static String token(Context c) {
        return of(c).getString("token", null);
    }

    static void save(Context c, String host, String token) {
        of(c).edit().putString("host", host).putString("token", token).apply();
    }

    static void forgetToken(Context c) {
        of(c).edit().remove("token").apply();
    }
}
