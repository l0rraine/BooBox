import java.nio.file.*;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.*;

// Run locally from the repository root. Never pass signing secrets on the command line.
class ConfigureSigning {
    private static final String REPO = "l0rraine/BooBox";

    private static void set(String key, String value) throws Exception {
        Process gh = new ProcessBuilder("gh", "secret", "set", key, "--repo", REPO)
                .redirectError(ProcessBuilder.Redirect.INHERIT)
                .redirectOutput(ProcessBuilder.Redirect.INHERIT).start();
        try (var input = gh.getOutputStream()) {
            input.write(value.getBytes(StandardCharsets.UTF_8));
        }
        if (gh.waitFor() != 0) throw new IllegalStateException("Cannot configure " + key);
    }

    public static void main(String[] args) throws Exception {
        boolean check = Arrays.equals(args, new String[]{"--check"});
        if (!check && !Arrays.equals(args, new String[]{"--upload-to", REPO})) {
            System.out.println("Usage: java .github/ConfigureSigning.java --upload-to " + REPO);
            return;
        }
        Path root = Path.of("src-tauri/gen/android");
        Properties props = new Properties();
        try (var input = Files.newInputStream(root.resolve("keystore.properties"))) {
            props.load(input);
        }
        Path file = root.resolve("app").resolve(props.getProperty("storeFile"));
        String alias = props.getProperty("keyAlias");
        String password = props.getProperty("password");
        var store = KeyStore.getInstance(file.toFile(), password.toCharArray());
        if (!(store.getKey(alias, password.toCharArray()) instanceof java.security.PrivateKey))
            throw new IllegalStateException("Missing signing key");
        // Export only the selected release key, even if the local store contains other entries.
        var release = KeyStore.getInstance("PKCS12");
        release.load(null, null);
        release.setKeyEntry(alias, store.getKey(alias, password.toCharArray()),
                password.toCharArray(), store.getCertificateChain(alias));
        var bytes = new java.io.ByteArrayOutputStream();
        release.store(bytes, password.toCharArray());
        var verify = KeyStore.getInstance("PKCS12");
        verify.load(new java.io.ByteArrayInputStream(bytes.toByteArray()), password.toCharArray());
        if (!store.getCertificate(alias).equals(verify.getCertificate(alias)) || !verify.isKeyEntry(alias))
            throw new IllegalStateException("Signing key export failed");
        String digest = HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256")
                .digest(verify.getCertificate(alias).getEncoded()));
        System.out.println("Release certificate SHA-256: " + digest);
        if (check) return;
        set("ANDROID_KEYSTORE_BASE64", Base64.getEncoder().encodeToString(bytes.toByteArray()));
        set("ANDROID_KEY_ALIAS", alias);
        set("ANDROID_KEY_PASSWORD", password);
    }
}
