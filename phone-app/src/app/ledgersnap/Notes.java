package app.ledgersnap;

import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;

/** Notification channel calls that are newer than the SDK this is compiled against. */
final class Notes {
    private static final String CHANNEL = "snap";

    static void channel(Context c) {
        try {
            Class<?> type = Class.forName("android.app.NotificationChannel");
            Object channel = type.getConstructor(String.class, CharSequence.class, int.class)
                    .newInstance(CHANNEL, "Ledger Snap", 2 /* low: no sound */);
            NotificationManager.class.getMethod("createNotificationChannel", type)
                    .invoke(c.getSystemService(Context.NOTIFICATION_SERVICE), channel);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    static Notification.Builder builder(Context c) {
        try {
            return Notification.Builder.class.getConstructor(Context.class, String.class).newInstance(c, CHANNEL);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }
}
