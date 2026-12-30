package app.ledgersnap;

import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;

/** Notification channel calls that are newer than the SDK this is compiled against. */
final class Notes {
    private static final String CHANNEL = "snap";
    private static final String LOGIN = "login";

    static void channel(Context c) {
        create(c, CHANNEL, "Ledger Snap", 2 /* low: no sound */);
        create(c, LOGIN, "Fortnite logins", 4 /* high: pops up over the game */);
    }

    private static void create(Context c, String id, String name, int importance) {
        try {
            Class<?> type = Class.forName("android.app.NotificationChannel");
            Object channel = type.getConstructor(String.class, CharSequence.class, int.class)
                    .newInstance(id, name, importance);
            NotificationManager.class.getMethod("createNotificationChannel", type)
                    .invoke(c.getSystemService(Context.NOTIFICATION_SERVICE), channel);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    static Notification.Builder builder(Context c) {
        return builder(c, CHANNEL);
    }

    static Notification.Builder loginBuilder(Context c) {
        return builder(c, LOGIN);
    }

    static boolean allowed(Context c) {
        try {
            return (Boolean) NotificationManager.class.getMethod("areNotificationsEnabled")
                    .invoke(c.getSystemService(Context.NOTIFICATION_SERVICE));
        } catch (Exception e) {
            return true;
        }
    }

    /** Removes a notification by itself once its link has expired. */
    static void expireAfter(Notification.Builder b, long ms) {
        try {
            Notification.Builder.class.getMethod("setTimeoutAfter", long.class).invoke(b, ms);
        } catch (Exception ignored) {
            // It stays until it is tapped or swiped away.
        }
    }

    private static Notification.Builder builder(Context c, String channel) {
        try {
            return Notification.Builder.class.getConstructor(Context.class, String.class).newInstance(c, channel);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }
}
