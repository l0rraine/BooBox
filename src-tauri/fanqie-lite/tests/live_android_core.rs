//! Optional live check for the trimmed kernel.
//! Run with:
//!   cargo test --manifest-path src-tauri/fanqie-lite/Cargo.toml \
//!     --test live_android_core -- --ignored --nocapture

use fanqie_lite::FanqieLite;
use std::path::PathBuf;
use std::time::Instant;

#[tokio::test]
#[ignore = "contacts upstream and registers a temporary anonymous device pool"]
async fn registers_devices_and_fetches_chapter_past_ten() {
    let root: PathBuf =
        std::env::temp_dir().join(format!("fanqie-lite-live-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let started = Instant::now();
    let result: Result<(), String> = async {
        let client = FanqieLite::open(root.join("device_pool.json"), vec![7u8; 32]).await?;
        let devices = client.ensure_devices().await?;
        println!(
            "device_count={devices} warmup_ms={}",
            started.elapsed().as_millis()
        );
        assert_eq!(devices, 5);

        for (chapter_no, book_id, item_id, declared) in [
            (11, "7276384138653862966", "7279983198358995456", 2057u64),
            (1000, "7276384138653862966", "7441233399940907582", 2083u64),
            (1922, "7276384138653862966", "7630762849136017982", 6630u64),
        ] {
            let chapter = client.fetch_chapter(book_id, item_id).await?;
            assert!(
                !chapter.is_paid(),
                "chapter {chapter_no} unexpectedly marked paid"
            );
            assert_eq!(chapter.declared_words, Some(declared));
            assert!(
                chapter.content_html.contains("<p "),
                "chapter {chapter_no} has no paragraphs"
            );
            assert!(!chapter.content_html.contains('\u{fffd}'));
            println!(
                "chapter={chapter_no} declared={} html_chars={} paid={}",
                declared,
                chapter.content_html.chars().count(),
                chapter.is_paid()
            );
        }
        Ok(())
    }
    .await;
    let _ = std::fs::remove_dir_all(&root);
    if let Err(error) = result {
        panic!("live fanqie-lite check failed: {error}");
    }
}
