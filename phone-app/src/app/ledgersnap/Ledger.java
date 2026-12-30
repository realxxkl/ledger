package app.ledgersnap;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** The few requests the app makes. No Android classes here, so it can be tested on a computer. */
final class Ledger {
    static final class Refused extends IOException {
        final int status;

        Refused(int status, String message) {
            super(message);
            this.status = status;
        }
    }

    static final class CheckIn {
        String shot;
        long nextMs = 6000;
        String link;
        String linkId;
        String linkFor;
    }

    /** Tells the Ledger what this app can do. 2: login links, 3: waits on an open request, 4: quicker screenshots. */
    static final int VERSION = 4;

    /** Overridden only by tests. */
    static String scheme = "https";

    private final String host;
    private final String token;

    Ledger(String host, String token) {
        this.host = host;
        this.token = token;
    }

    /** "https://My-Ledger.vercel.app/live" becomes "my-ledger.vercel.app"; null if it is not an address. */
    static String cleanHost(String raw) {
        if (raw == null) return null;
        String host = raw.trim().toLowerCase(Locale.ROOT).replaceFirst("^https?://", "").replaceFirst("[/?#].*$", "");
        return host.matches("[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\\d{1,5})?") ? host : null;
    }

    static String pair(String host, String code, String phoneName) throws IOException {
        String body = "{\"code\":" + quote(code) + ",\"name\":" + quote(phoneName) + "}";
        String reply = new Ledger(host, null).post("/api/phone/pair", "application/json", body.getBytes("UTF-8"));
        String token = field(reply, "token");
        if (token == null) throw new IOException("The Ledger sent an unexpected answer.");
        return token;
    }

    CheckIn checkIn(boolean on) throws IOException {
        String reply = post("/api/phone/poll?v=" + VERSION + (on ? "" : "&off=1"), "application/json", new byte[0]);
        CheckIn result = new CheckIn();
        result.shot = field(reply, "shot");
        result.linkId = field(reply, "linkId");
        result.linkFor = field(reply, "linkFor");
        // Only Epic's own site is ever opened, whatever the answer says.
        String link = field(reply, "link");
        if (link != null && link.startsWith("https://www.epicgames.com/")) result.link = link;
        Matcher next = Pattern.compile("\"next\"\\s*:\\s*(\\d{1,7})").matcher(reply);
        if (next.find()) result.nextMs = Math.max(50, Math.min(60000, Long.parseLong(next.group(1))));
        return result;
    }

    void sendShot(String id, byte[] jpeg) throws IOException {
        post("/api/phone/shot?id=" + URLEncoder.encode(id, "UTF-8"), "image/jpeg", jpeg);
    }

    void sendFailure(String id, String reason) throws IOException {
        post("/api/phone/shot?id=" + URLEncoder.encode(id, "UTF-8") + "&error=" + URLEncoder.encode(reason, "UTF-8"), "application/json", new byte[0]);
    }

    /** Reports that the login was opened or is showing as a notification, or what went wrong. */
    void linkResult(String id, boolean opened, String problem) throws IOException {
        post("/api/phone/link?id=" + URLEncoder.encode(id, "UTF-8")
                + (opened ? "&opened=1" : "") + (problem == null ? "" : "&error=" + URLEncoder.encode(problem, "UTF-8")), "application/json", new byte[0]);
    }

    private String post(String path, String type, byte[] body) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(scheme + "://" + host + path).openConnection();
        c.setConnectTimeout(8000);
        c.setReadTimeout(20000);
        // The key must never follow a redirect to somewhere else.
        c.setInstanceFollowRedirects(false);
        c.setRequestMethod("POST");
        c.setRequestProperty("Content-Type", type);
        if (token != null) c.setRequestProperty("Authorization", "Bearer " + token);
        c.setDoOutput(true);
        c.setFixedLengthStreamingMode(body.length);
        OutputStream out = c.getOutputStream();
        out.write(body);
        out.close();
        int status = c.getResponseCode();
        // Reading to the end lets the next check reuse this connection, which saves battery.
        InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
        String reply = in == null ? "" : read(in);
        if (status == 200) return reply;
        String message = field(reply, "error");
        throw new Refused(status, message != null ? message : "The Ledger answered with error " + status + ".");
    }

    private static String read(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] chunk = new byte[4096];
        int n;
        while ((n = in.read(chunk)) > 0 && out.size() < 200000) out.write(chunk, 0, n);
        in.close();
        return out.toString("UTF-8");
    }

    private static String field(String json, String name) {
        Matcher m = Pattern.compile("\"" + name + "\"\\s*:\\s*\"([^\"\\\\]*)\"").matcher(json);
        return m.find() ? m.group(1) : null;
    }

    private static String quote(String s) {
        return "\"" + s.replaceAll("[\"\\\\\\p{Cntrl}]", " ") + "\"";
    }
}
