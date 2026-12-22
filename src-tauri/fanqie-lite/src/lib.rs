//! Minimal Fanqie device-registration and chapter-content client.
//!
//! This crate is a trimmed GPL-3.0 derivative of fqapi-core (see NOTICE and
//! README.md). It deliberately carries only the pieces needed by the Android
//! application's device registration and single-chapter text path.

#![allow(deprecated)]

pub mod chapter;
pub mod config;
pub mod crypto;
pub mod device;
pub mod json;
pub mod sign;
pub mod timeutil;
pub mod upstream;

pub use chapter::{AppChapter, FanqieLite};
