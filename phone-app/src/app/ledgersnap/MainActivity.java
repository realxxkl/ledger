package app.ledgersnap;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.DialogInterface;
import android.content.Intent;
import android.graphics.Typeface;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.InputType;
import android.view.View;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

public final class MainActivity extends Activity {
    private static final int ASK_SCREEN = 1;
    private static final int ASK_NOTES = 2;
    private static final int INK = 0xFFF2F1EA;
    private static final int MUTED = 0xFFA5A79C;
    private static final int ACCENT = 0xFFD6F24B;
    private static final int BG = 0xFF111210;

    private final Handler ui = new Handler(Looper.getMainLooper());
    private TextView state;
    private TextView detail;
    private Button toggle;
    private Button disconnect;
    private TextView autoNote;
    private Button autoOpen;
    private LinearLayout pairing;
    private EditText hostBox;
    private EditText codeBox;
    private Button connect;
    private TextView error;
    private String handledLink;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (saved != null) handledLink = saved.getString("link");
        build();
        openLink(getIntent());
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putString("link", handledLink);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        openLink(intent);
    }

    @Override
    protected void onResume() {
        super.onResume();
        refresh.run();
    }

    @Override
    protected void onPause() {
        ui.removeCallbacks(refresh);
        super.onPause();
    }

    private final Runnable refresh = new Runnable() {
        @Override
        public void run() {
            show();
            ui.removeCallbacks(this);
            ui.postDelayed(this, 1000);
        }
    };

    private void show() {
        boolean paired = Prefs.token(this) != null;
        boolean on = SnapService.running;
        state.setText(on ? "On" : paired ? "Off" : "Not connected");
        state.setTextColor(on ? ACCENT : INK);
        String note = SnapService.status;
        detail.setText(!paired ? (note.isEmpty() ? "Get a code on the Ledger's Live page, under Phone screenshots." : note)
                : !note.isEmpty() ? note
                : "Turn this on before you open Fortnite. Android asks for permission to see the screen each time.");
        toggle.setVisibility(paired ? View.VISIBLE : View.GONE);
        toggle.setText(on ? "Turn off" : "Turn on");
        pairing.setVisibility(paired ? View.GONE : View.VISIBLE);
        boolean auto = Settings.canDrawOverlays(this);
        autoNote.setVisibility(paired && !auto ? View.VISIBLE : View.GONE);
        autoOpen.setVisibility(paired && !auto ? View.VISIBLE : View.GONE);
        disconnect.setVisibility(paired && !on ? View.VISIBLE : View.GONE);
        if (paired) disconnect.setText("Disconnect from " + Prefs.host(this));
    }

    private void turnOn() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != 0) {
            requestPermissions(new String[] {"android.permission.POST_NOTIFICATIONS"}, ASK_NOTES);
            return;
        }
        askForScreen();
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] names, int[] results) {
        // It works without notifications too; they only show that it is on.
        if (request == ASK_NOTES) askForScreen();
    }

    private void askForScreen() {
        MediaProjectionManager manager = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        Intent ask = null;
        if (Build.VERSION.SDK_INT >= 34) {
            // Asks for the whole screen, so Android does not offer "a single app".
            try {
                Class<?> config = Class.forName("android.media.projection.MediaProjectionConfig");
                Object whole = config.getMethod("createConfigForDefaultDisplay").invoke(null);
                ask = (Intent) MediaProjectionManager.class.getMethod("createScreenCaptureIntent", config).invoke(manager, whole);
            } catch (Exception ignored) {
                // The older request below still works; the user picks "Entire screen".
            }
        }
        startActivityForResult(ask != null ? ask : manager.createScreenCaptureIntent(), ASK_SCREEN);
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        if (request != ASK_SCREEN) return;
        if (result != RESULT_OK || data == null) {
            SnapService.status = "Screen permission was not given, so it stayed off.";
            show();
            return;
        }
        SnapService.status = "";
        Intent start = new Intent(this, SnapService.class)
                .putExtra(SnapService.EXTRA_RESULT, result)
                .putExtra(SnapService.EXTRA_DATA, data);
        try {
            Context.class.getMethod("startForegroundService", Intent.class).invoke(this, start);
        } catch (Exception e) {
            SnapService.status = "Android did not let it start. Try again.";
        }
        show();
    }

    /** A link from the Ledger page. Any website could open one, so the address is confirmed first. */
    private void openLink(Intent intent) {
        Uri link = intent == null ? null : intent.getData();
        if (link == null || !"ledgersnap".equals(link.getScheme()) || link.toString().equals(handledLink)) return;
        handledLink = link.toString();
        final String host = Ledger.cleanHost(link.getQueryParameter("host"));
        final String code = link.getQueryParameter("code");
        if (host == null || code == null) return;
        new AlertDialog.Builder(this)
                .setTitle("Connect to this Ledger?")
                .setMessage(host + "\n\nWhile Ledger Snap is on, this site can take screenshots of your phone. Continue only if it is your own Ledger.")
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Connect", new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface d, int which) {
                        if (SnapService.running) startService(new Intent(MainActivity.this, SnapService.class).setAction(SnapService.ACTION_STOP));
                        pair(host, code);
                    }
                })
                .show();
    }

    private void pair(final String host, final String code) {
        connect.setEnabled(false);
        error.setText("Connecting…");
        new Thread(new Runnable() {
            @Override
            public void run() {
                String problem = null;
                try {
                    Prefs.save(getApplicationContext(), host, Ledger.pair(host, code, Build.MANUFACTURER + " " + Build.MODEL));
                    SnapService.status = "Connected. Turn it on before you open Fortnite.";
                } catch (Ledger.Refused e) {
                    problem = e.status == 403 || e.status == 400 ? e.getMessage() : "This address did not answer like a Ledger. Check it.";
                } catch (Exception e) {
                    problem = "Could not reach " + host + ". Check the address and your internet.";
                }
                final String text = problem;
                ui.post(new Runnable() {
                    @Override
                    public void run() {
                        connect.setEnabled(true);
                        error.setText(text == null ? "" : text);
                        if (text == null) codeBox.setText("");
                        show();
                        if (text != null && Prefs.token(MainActivity.this) != null) {
                            new AlertDialog.Builder(MainActivity.this).setMessage(text).setPositiveButton("OK", null).show();
                        }
                    }
                });
            }
        }).start();
    }

    // ---- layout ----

    private int dp(float v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private TextView text(LinearLayout parent, String value, float size, int color, boolean bold) {
        TextView v = new TextView(this);
        v.setText(value);
        v.setTextSize(size);
        v.setTextColor(color);
        if (bold) v.setTypeface(Typeface.DEFAULT_BOLD);
        parent.addView(v, row(8));
        return v;
    }

    private EditText box(LinearLayout parent, String label, String hint, int type) {
        TextView name = text(parent, label, 14, INK, true);
        EditText v = new EditText(this);
        v.setId(View.generateViewId());
        name.setLabelFor(v.getId());
        v.setHint(hint);
        v.setTextColor(INK);
        v.setHintTextColor(MUTED);
        v.setInputType(type);
        v.setSingleLine(true);
        parent.addView(v, row(0));
        return v;
    }

    private Button button(LinearLayout parent, String label, boolean primary, View.OnClickListener onClick) {
        Button v = new Button(this);
        v.setText(label);
        v.setAllCaps(false);
        v.setTextSize(17);
        v.setMinHeight(dp(56));
        if (primary) {
            v.setTextColor(BG);
            v.setBackgroundTintList(android.content.res.ColorStateList.valueOf(ACCENT));
        } else {
            v.setTextColor(INK);
        }
        v.setOnClickListener(onClick);
        parent.addView(v, row(16));
        return v;
    }

    private LinearLayout.LayoutParams row(int top) {
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        p.topMargin = dp(top);
        return p;
    }

    private void build() {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        page.setPadding(dp(24), dp(40), dp(24), dp(24));
        scroll.addView(page);
        text(page, "Ledger Snap", 16, MUTED, true);
        state = text(page, "", 40, INK, true);
        detail = text(page, "", 16, MUTED, false);
        toggle = button(page, "", true, new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (SnapService.running) {
                    startService(new Intent(MainActivity.this, SnapService.class).setAction(SnapService.ACTION_STOP));
                    ui.postDelayed(refresh, 200);
                } else {
                    turnOn();
                }
            }
        });

        autoNote = text(page, "Logins sent from the Ledger come as notifications. Allow \u201cDisplay over other apps\u201d for Ledger Snap and they open by themselves, even over Fortnite.", 15, MUTED, false);
        ((LinearLayout.LayoutParams) autoNote.getLayoutParams()).topMargin = dp(28);
        autoOpen = button(page, "Open logins by themselves", false, new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                Uri me = Uri.parse("package:" + getPackageName());
                try {
                    startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, me));
                } catch (Exception e) {
                    startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, me));
                }
            }
        });

        pairing = new LinearLayout(this);
        pairing.setOrientation(LinearLayout.VERTICAL);
        page.addView(pairing, row(16));
        hostBox = box(pairing, "Ledger address", "my-ledger.vercel.app", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        if (Prefs.host(this) != null) hostBox.setText(Prefs.host(this));
        codeBox = box(pairing, "Code", "ABCD-2345", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        connect = button(pairing, "Connect", true, new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                String host = Ledger.cleanHost(hostBox.getText().toString());
                String code = codeBox.getText().toString().trim();
                if (host == null) error.setText("Enter the Ledger address, like my-ledger.vercel.app.");
                else if (code.isEmpty()) error.setText("Enter the code from the Ledger's Live page.");
                else pair(host, code);
            }
        });
        error = text(pairing, "", 15, 0xFFFF9B85, true);
        error.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);

        disconnect = button(page, "", false, new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                Prefs.forgetToken(MainActivity.this);
                SnapService.status = "";
                show();
            }
        });
        setContentView(scroll);
    }
}
