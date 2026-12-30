package app.ledgersnap;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.Display;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * Runs only while the user has it switched on.
 *
 * Battery: the screen mirror has no target until a screenshot is asked for, so nothing is drawn or
 * recorded in between. The Ledger is asked for work every few seconds only while the screen is on,
 * and the service ends by itself after a while without use.
 */
public final class SnapService extends Service {
    static final String ACTION_STOP = "app.ledgersnap.STOP";
    static final String EXTRA_RESULT = "result";
    static final String EXTRA_DATA = "data";

    static volatile boolean running;
    static volatile String status = "";

    private static final String TAG = "LedgerSnap";
    private static final int NOTE_RUNNING = 1;
    private static final int NOTE_STOPPED = 2;
    private static final int NOTE_LOGIN = 3;
    private static final long LOGIN_VALID_MS = 5 * 60 * 1000L - 15000L;
    private static final int TYPE_MEDIA_PROJECTION = 0x20;
    private static final long IDLE_OFF_MS = 2 * 60 * 60 * 1000L;
    private static final int MAX_JPEG = 3800000;
    private static final int SEND_QUALITY = 82;
    private static final int KEEP_QUALITY = 92;
    /** A picture that stayed the newest this long is settled. */
    private static final long SETTLED_MS = 60;

    private final Handler main = new Handler(Looper.getMainLooper());
    private HandlerThread thread;
    private Handler worker;
    private MediaProjection projection;
    private VirtualDisplay mirror;
    private int mirrorWidth;
    private int mirrorHeight;
    private BroadcastReceiver screenWatch;
    private Ledger ledger;
    private volatile boolean stopping;
    private volatile long lastUsed;
    private long errorDelay;

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || ACTION_STOP.equals(intent.getAction())) {
            stop(null);
            return START_NOT_STICKY;
        }
        if (projection != null) return START_NOT_STICKY;
        try {
            begin(intent);
        } catch (Exception e) {
            Log.e(TAG, "start", e);
            stop("Could not start: " + e.getMessage());
        }
        return START_NOT_STICKY;
    }

    private void begin(Intent intent) throws Exception {
        Notes.channel(this);
        Service.class.getMethod("startForeground", int.class, Notification.class, int.class)
                .invoke(this, NOTE_RUNNING, runningNote("Ready for a screenshot"), TYPE_MEDIA_PROJECTION);

        String host = Prefs.host(this);
        String token = Prefs.token(this);
        if (host == null || token == null) throw new IOException("not connected to a Ledger");
        ledger = new Ledger(host, token);

        Intent data = intent.getParcelableExtra(EXTRA_DATA);
        MediaProjectionManager manager = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
        projection = manager.getMediaProjection(intent.getIntExtra(EXTRA_RESULT, 0), data);
        projection.registerCallback(new MediaProjection.Callback() {
            @Override
            public void onStop() {
                // Android ends the permission when the phone is locked or the user stops it.
                if (!stopping) stop("Android ended the screen permission, for example because the phone was locked.");
            }
        }, main);
        DisplayMetrics m = screen();
        mirrorWidth = m.widthPixels;
        mirrorHeight = m.heightPixels;
        mirror = projection.createVirtualDisplay("ledger-snap", m.widthPixels, m.heightPixels, m.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, null, null, main);

        thread = new HandlerThread("snap");
        thread.start();
        worker = new Handler(thread.getLooper());
        lastUsed = SystemClock.elapsedRealtime();
        running = true;
        setStatus("On. Ready for a screenshot.");

        screenWatch = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent change) {
                worker.removeCallbacks(check);
                if (Intent.ACTION_SCREEN_ON.equals(change.getAction())) worker.post(check);
            }
        };
        IntentFilter filter = new IntentFilter(Intent.ACTION_SCREEN_OFF);
        filter.addAction(Intent.ACTION_SCREEN_ON);
        registerReceiver(screenWatch, filter);
        worker.post(check);
    }

    private final Runnable check = new Runnable() {
        @Override
        public void run() {
            if (stopping || !((PowerManager) getSystemService(POWER_SERVICE)).isInteractive()) return;
            if (SystemClock.elapsedRealtime() - lastUsed > IDLE_OFF_MS) {
                stopSoon("Turned off after 2 hours without a screenshot.");
                return;
            }
            long next;
            try {
                Ledger.CheckIn work = ledger.checkIn(true);
                if (errorDelay > 0) setStatus("On. Ready for a screenshot.");
                errorDelay = 0;
                next = work.nextMs;
                if (work.linkId != null) {
                    lastUsed = SystemClock.elapsedRealtime();
                    openLogin(work);
                }
                if (work.shot != null) {
                    lastUsed = SystemClock.elapsedRealtime();
                    answer(work.shot);
                    next = 50;
                }
            } catch (Ledger.Refused e) {
                if (e.status == 401) {
                    Prefs.forgetToken(SnapService.this);
                    stopSoon("The Ledger disconnected this phone. Connect it again.");
                    return;
                }
                next = backOff(e);
            } catch (Exception e) {
                next = backOff(e);
            }
            worker.removeCallbacks(this);
            if (!stopping) worker.postDelayed(this, next);
        }
    };

    private long backOff(Exception e) {
        Log.w(TAG, "check", e);
        errorDelay = Math.min(30000, Math.max(5000, errorDelay * 2));
        setStatus("On, but the Ledger cannot be reached. Trying again.");
        return errorDelay;
    }

    /**
     * Opens the login in the browser, which hands over to Fortnite. Over another app Android only allows
     * this with the "display over other apps" permission; without it the login comes as a notification.
     */
    private void openLogin(Ledger.CheckIn work) {
        String problem = null;
        boolean opened = false;
        if (work.link == null) {
            problem = "The phone got a link it does not trust.";
        } else {
            Intent open = new Intent(Intent.ACTION_VIEW, Uri.parse(work.link)).addCategory(Intent.CATEGORY_BROWSABLE)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    // Lets the browser reuse one tab instead of piling them up.
                    .putExtra("com.android.browser.application_id", getPackageName());
            if (Settings.canDrawOverlays(this)) {
                try {
                    startActivity(open);
                    opened = true;
                } catch (Exception e) {
                    Log.w(TAG, "open", e);
                }
            }
            if (!opened && !Notes.allowed(this)) {
                problem = "In Ledger Snap, tap \u201cOpen logins by themselves\u201d, then try again.";
            } else {
                noteLogin(work, open, opened);
            }
        }
        try {
            ledger.linkResult(work.linkId, opened, problem);
        } catch (Exception e) {
            Log.w(TAG, "link", e);
        }
    }

    /** Pops up only when the login could not be opened; otherwise a silent way back to it. */
    private void noteLogin(Ledger.CheckIn work, Intent open, boolean opened) {
        PendingIntent tap = PendingIntent.getActivity(this, 2, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        boolean named = work.linkFor != null && !work.linkFor.isEmpty();
        Notification.Builder note = (opened ? Notes.builder(this) : Notes.loginBuilder(this)).setSmallIcon(R.drawable.glyph)
                .setContentTitle(named ? "Fortnite login: " + work.linkFor : "Fortnite login")
                .setContentText(opened ? "Opened. Tap only if nothing appeared." : "Tap to log in. Works for 5 minutes.")
                .setContentIntent(tap).setAutoCancel(true);
        Notes.expireAfter(note, LOGIN_VALID_MS);
        // Cancelled first so a second login pops up again instead of changing silently.
        notes().cancel(NOTE_LOGIN);
        notes().notify(NOTE_LOGIN, note.build());
    }

    private void answer(String id) {
        try {
            Bitmap picture = capture();
            byte[] jpeg = toJpeg(picture, SEND_QUALITY);
            for (int attempt = 0; ; attempt++) {
                try {
                    ledger.sendShot(id, jpeg);
                    break;
                } catch (Ledger.Refused e) {
                    throw e;
                } catch (IOException e) {
                    if (attempt >= 1) throw e;
                    SystemClock.sleep(700);
                }
            }
            // The Ledger has it already; the phone's own, sharper copy is made afterwards.
            boolean saved = save(toJpeg(picture, KEEP_QUALITY));
            picture.recycle();
            String time = new SimpleDateFormat("HH:mm", Locale.getDefault()).format(new Date());
            setStatus(saved ? "Sent at " + time + " and saved in Pictures/Ledger." : "Sent at " + time + ", but it could not be saved on the phone.");
        } catch (Exception e) {
            Log.e(TAG, "shot", e);
            String reason = e.getMessage() == null ? "The phone could not take a screenshot." : e.getMessage();
            setStatus("Last screenshot failed: " + reason);
            try {
                ledger.sendFailure(id, reason);
            } catch (Exception ignored) {
                // The Ledger page reports a timeout by itself.
            }
        }
    }

    /** Points the mirror at a buffer just long enough to get one settled picture. */
    private Bitmap capture() throws IOException {
        DisplayMetrics m = screen();
        int width = m.widthPixels;
        int height = m.heightPixels;
        ImageReader reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 3);
        Bitmap best = null;
        try {
            // Only a phone that was turned since the last time needs a moment for the picture to turn too.
            boolean turned = width != mirrorWidth || height != mirrorHeight;
            if (turned) {
                mirror.resize(width, height, m.densityDpi);
                mirrorWidth = width;
                mirrorHeight = height;
            }
            mirror.setSurface(reader.getSurface());
            long start = SystemClock.elapsedRealtime();
            long newest = 0;
            while (SystemClock.elapsedRealtime() - start < 3000) {
                SystemClock.sleep(15);
                Image image = reader.acquireLatestImage();
                if (image == null) {
                    // A still screen sends no second frame, so the first one is the picture.
                    long now = SystemClock.elapsedRealtime();
                    if (best != null && now - newest >= SETTLED_MS && now - start >= (turned ? 300 : 0) && (now - start > 600 || !isBlack(best))) break;
                    continue;
                }
                Bitmap frame;
                try {
                    frame = toBitmap(image, width, height);
                } finally {
                    image.close();
                }
                if (best != null) best.recycle();
                best = frame;
                newest = SystemClock.elapsedRealtime();
                // On a moving screen every frame is new, so do not wait for a quiet moment.
                if (newest - start > (turned ? 300 : 150) && !isBlack(best)) break;
            }
        } finally {
            if (!stopping && mirror != null) mirror.setSurface(null);
            reader.close();
        }
        if (best == null) throw new IOException("The phone gave no picture. Turn Ledger Snap off and on again.");
        if (isBlack(best)) throw new IOException("The screenshot came out black. This screen may block screenshots.");
        return best;
    }

    private static Bitmap toBitmap(Image image, int width, int height) {
        Image.Plane plane = image.getPlanes()[0];
        ByteBuffer pixels = plane.getBuffer();
        int paddedWidth = plane.getRowStride() / plane.getPixelStride();
        // The last row may come without its padding, so copy into a full-size buffer first.
        ByteBuffer full = ByteBuffer.allocateDirect(plane.getRowStride() * height);
        if (pixels.remaining() > full.capacity()) pixels.limit(pixels.position() + full.capacity());
        full.put(pixels);
        full.rewind();
        Bitmap padded = Bitmap.createBitmap(paddedWidth, height, Bitmap.Config.ARGB_8888);
        padded.copyPixelsFromBuffer(full);
        if (paddedWidth == width) return padded;
        Bitmap exact = Bitmap.createBitmap(padded, 0, 0, width, height);
        if (exact != padded) padded.recycle();
        return exact;
    }

    private static boolean isBlack(Bitmap b) {
        for (int y = 1; y < 24; y++) {
            for (int x = 1; x < 24; x++) {
                int p = b.getPixel(b.getWidth() * x / 24, b.getHeight() * y / 24);
                if (((p >> 16) & 255) > 12 || ((p >> 8) & 255) > 12 || (p & 255) > 12) return false;
            }
        }
        return true;
    }

    private static byte[] toJpeg(Bitmap picture, int best) {
        ByteArrayOutputStream out = new ByteArrayOutputStream(1 << 20);
        for (int quality = best; ; quality -= 12) {
            out.reset();
            picture.compress(Bitmap.CompressFormat.JPEG, quality, out);
            if (out.size() <= MAX_JPEG || quality < 50) return out.toByteArray();
        }
    }

    private boolean save(byte[] jpeg) {
        ContentResolver files = getContentResolver();
        Uri entry = null;
        try {
            ContentValues v = new ContentValues();
            v.put("_display_name", "ledger-" + new SimpleDateFormat("yyyy-MM-dd-HHmmss", Locale.US).format(new Date()) + ".jpg");
            v.put("mime_type", "image/jpeg");
            v.put("relative_path", "Pictures/Ledger");
            v.put("is_pending", 1);
            entry = files.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, v);
            if (entry == null) return false;
            OutputStream out = files.openOutputStream(entry);
            if (out == null) throw new IOException("no file");
            try {
                out.write(jpeg);
            } finally {
                out.close();
            }
            ContentValues done = new ContentValues();
            done.put("is_pending", 0);
            files.update(entry, done, null, null);
            return true;
        } catch (Exception e) {
            Log.e(TAG, "save", e);
            if (entry != null) files.delete(entry, null, null);
            return false;
        }
    }

    private DisplayMetrics screen() {
        DisplayMetrics m = new DisplayMetrics();
        ((DisplayManager) getSystemService(DISPLAY_SERVICE)).getDisplay(Display.DEFAULT_DISPLAY).getRealMetrics(m);
        return m;
    }

    private void setStatus(String text) {
        if (stopping) return;
        status = text;
        notes().notify(NOTE_RUNNING, runningNote(text));
    }

    private NotificationManager notes() {
        return (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
    }

    private PendingIntent openApp() {
        return PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
    }

    private Notification runningNote(String text) {
        Intent off = new Intent(this, SnapService.class).setAction(ACTION_STOP);
        return Notes.builder(this)
                .setSmallIcon(R.drawable.glyph)
                .setContentTitle("Ledger Snap is on")
                .setContentText(text)
                .setContentIntent(openApp())
                .setOngoing(true)
                .setShowWhen(false)
                .addAction(new Notification.Action.Builder(null, "Turn off",
                        PendingIntent.getService(this, 1, off, PendingIntent.FLAG_IMMUTABLE)).build())
                .build();
    }

    private void stopSoon(final String why) {
        main.post(new Runnable() {
            @Override
            public void run() {
                stop(why);
            }
        });
    }

    /** Main thread only. A reason is shown to the user; null means they turned it off themselves. */
    private void stop(String why) {
        if (!stopping) {
            stopping = true;
            running = false;
            status = why == null ? "" : why;
            if (why != null) {
                Notes.channel(this);
                notes().notify(NOTE_STOPPED, Notes.builder(this).setSmallIcon(R.drawable.glyph)
                        .setContentTitle("Ledger Snap turned off").setContentText(why)
                        .setStyle(new Notification.BigTextStyle().bigText(why))
                        .setContentIntent(openApp()).setAutoCancel(true).build());
            }
        }
        stopForeground(true);
        stopSelf();
    }

    @Override
    public void onDestroy() {
        stopping = true;
        running = false;
        if (screenWatch != null) unregisterReceiver(screenWatch);
        if (worker != null) {
            worker.removeCallbacksAndMessages(null);
            final Ledger last = ledger;
            final VirtualDisplay oldMirror = mirror;
            final MediaProjection oldProjection = projection;
            // After any screenshot in progress: free the screen permission and tell the Ledger we are off.
            worker.post(new Runnable() {
                @Override
                public void run() {
                    if (oldMirror != null) oldMirror.release();
                    if (oldProjection != null) oldProjection.stop();
                    try {
                        last.checkIn(false);
                    } catch (Exception ignored) {
                        // It is shown as off after a few seconds anyway.
                    }
                }
            });
            thread.quitSafely();
        } else if (projection != null) {
            projection.stop();
        }
        super.onDestroy();
    }
}
