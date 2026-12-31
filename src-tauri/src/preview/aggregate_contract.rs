//! Local regression for authored fixtures only. No user accounts or public sites.
use super::{add_to_shelf, cache_key, restored, Store};
use crate::rules::{
    engine::*, front_guard::GuardState, legado::reader_book_url, scheduler::HostScheduler,
};
use crate::{db::Db, models::*};
use reqwest::cookie::Jar;
use std::sync::Arc;

async fn check_chapter(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    ch: &Chapter,
    title: &str,
    tag: &str,
) {
    let n = ch.idx + 1;
    assert_eq!(ch.title, format!("第{n}章"));
    let fetched = fetch_content(ctx, source, &ch.url, &ch.title)
        .await
        .unwrap();
    let expected = format!(
        "{title}{tag}{n}开头。{}{n}结尾。",
        "山路向北，行人过桥。".repeat(60)
    );
    assert_eq!(fetched.content.trim(), expected);
}

#[tokio::test]
#[ignore = "run npm run test:aggregate"]
async fn converter_aggregate_contract() {
    let bytes = std::fs::read(std::env::var_os("BOOBOX_AGGREGATE_CONTRACT").unwrap()).unwrap();
    let raw: Vec<serde_json::Value> = serde_json::from_slice(&bytes).unwrap();
    let sources: Vec<_> = raw.iter().map(|v| crate::rules::legado::convert_legado(v).unwrap().0).collect();
    assert_eq!(sources.len(), 3);
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("shelf.db");
    let db = Db::open(&path).unwrap();
    let jar = Arc::new(Jar::default());
    let client = reqwest::Client::builder()
        .no_proxy()
        .cookie_provider(jar.clone())
        .build()
        .unwrap();
    let guard = GuardState::new(jar);
    let settings = AppSettings::default();
    let mut scheduler = HostScheduler::new(None);
    // Explicit consent only for the authored loopback fixtures.
    scheduler.consent = crate::rules::consent::Consent::simulated(true);
    let ctx = EngineContext {
        client: &client,
        guard: &guard,
        settings: &settings,
        scheduler: &scheduler,
    };
    let store = Store::default();
    let mut choices = Vec::new();
    for (idx, source) in sources.iter().enumerate() {
        let tag = ["丙", "甲", "乙"][idx];
        let revision = db
            .save_source(source, &Default::default(), &serde_json::Value::Null)
            .unwrap()
            .updated_at;
        if idx == 2 {
            let mut missing_header = source.clone();
            missing_header
                .scripts
                .as_mut()
                .unwrap()
                .fields
                .remove("header");
            missing_header.max_retries = Some(0);
            assert!(search_source(&ctx, &missing_header, "星河").await.is_err());
        }
        for name in ["星河", "漢字"] {
            let keyword = if idx == 1 {
                format!("{name}@甲")
            } else {
                name.to_string()
            };
            let rows = search_source(&ctx, source, &keyword).await.unwrap();
            assert_eq!(rows.len(), 1, "{}", source.name);
            let item = &rows[0];
            assert_eq!(item.name, name);
            assert_eq!(item.author, "山人");
            let url = reader_book_url(item.book_url.clone(), &scheduler.consent)
                .await
                .unwrap();
            assert_eq!(url, item.book_url);
            assert!(url.contains(r#",{"type":""#));
            let detail = fetch_detail(&ctx, source, &url).await.unwrap();
            assert_eq!(detail.name, name);
            assert_eq!(detail.author, item.author);
            let toc = fetch_toc(&ctx, source, &detail).await.unwrap();
            assert_eq!(toc.chapters.len(), 2);
            for ch in &toc.chapters {
                check_chapter(&ctx, source, ch, name, tag).await;
            }
            if name == "星河" {
                let report = test_with_ui(&ctx, source, &keyword, false).await;
                assert!(report.ok, "{}", report.summary);
                assert!(!serde_json::to_string(&report.steps)
                    .unwrap()
                    .contains("base64,"));
                let key = cache_key(&source.id, &url);
                store.catalogs.put(&key, revision, &detail, &toc.chapters);
                if idx == 0 {
                    store
                        .catalogs
                        .0
                        .lock()
                        .unwrap()
                        .get_mut(&key)
                        .unwrap()
                        .start = Some((std::time::Instant::now(), 1));
                }
                choices.push((url, detail.toc_url, toc.chapters));
            }
        }
    }
    let input: AddBookInput = serde_json::from_value(serde_json::json!({
        "sourceId":sources[0].id,"bookUrl":choices[0].0,"name":"星河","author":"山人"
    }))
    .unwrap();
    let added = add_to_shelf(&db, &store, input, &scheduler.consent)
        .await
        .unwrap();
    assert_eq!(added.current_chapter_idx, 1);
    assert_eq!(added.toc_url, choices[0].1);
    let id = added.id;
    assert_eq!(db.get_chapters(&id).unwrap()[1].url, choices[0].2[1].url);
    drop(store);
    db.update_progress(&id, 1, "第2章", Some(3), Some(0.5))
        .unwrap();
    for idx in [1, 2, 0] {
        let mut book = db.get_book(&id).unwrap().unwrap();
        let (url, toc, chapters) = &choices[idx];
        book.source_id = sources[idx].id.clone();
        book.url = reader_book_url(url.clone(), &scheduler.consent)
            .await
            .unwrap();
        let previous = db.source_position(&id, &book.source_id, &book.url).unwrap();
        let (index, page, scroll) =
            restored(previous, chapters, &book.name).unwrap_or((0, idx as i64, 0.25));
        book.current_chapter_idx = index as i64;
        book.current_chapter_title = chapters[index].title.clone();
        book.current_page_idx = page;
        book.current_scroll_pct = scroll;
        db.commit_catalog(&id, toc, chapters, Some(&book)).unwrap();
    }
    drop(db);
    let reopened = Db::open(&path).unwrap();
    let book = reopened.get_book(&id).unwrap().unwrap();
    assert_eq!(book.url, choices[0].0);
    assert_eq!(
        (
            book.current_chapter_idx,
            book.current_page_idx,
            book.current_scroll_pct
        ),
        (1, 3, 0.5)
    );
    let fresh = HostScheduler::new(None);
    let ctx = EngineContext {
        scheduler: &fresh,
        ..ctx
    };
    for (idx, (url, _, chapters)) in choices.iter().enumerate() {
        let source = reopened.get_source(&sources[idx].id).unwrap().unwrap().rule;
        let pos = reopened
            .source_position(&id, &source.id, url)
            .unwrap()
            .unwrap();
        let expected = if idx == 0 {
            (1, 3, 0.5)
        } else {
            (0, idx as i64, 0.25)
        };
        assert_eq!(pos.0, chapters[expected.0].url);
        assert_eq!(restored(Some(pos), chapters, "星河"), Some(expected));
        let detail = fetch_detail(&ctx, &source, url).await.unwrap();
        let toc = fetch_toc(&ctx, &source, &detail).await.unwrap();
        check_chapter(
            &ctx,
            &source,
            &toc.chapters[1],
            "星河",
            ["丙", "甲", "乙"][idx],
        )
        .await;
    }
    let chapters = reopened.get_chapters(&id).unwrap();
    check_chapter(&ctx, &sources[0], &chapters[1], "星河", "丙").await;
    let backup = tmp.path().join("shelf.db.gz");
    reopened.export_to(&backup).unwrap();
    let restored = Db::open_memory().unwrap();
    restored.import_from(&backup).unwrap();
    let book = restored.get_book(&id).unwrap().unwrap();
    assert_eq!(book.current_chapter_idx, 1);
    let source = restored.get_source(&book.source_id).unwrap().unwrap().rule;
    let detail = fetch_detail(&ctx, &source, &book.url).await.unwrap();
    let toc = fetch_toc(&ctx, &source, &detail).await.unwrap();
    check_chapter(&ctx, &source, &toc.chapters[1], "星河", "丙").await;
}
