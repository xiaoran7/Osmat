use std::{
    collections::{HashMap, VecDeque},
    io::BufWriter,
    path::Path,
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc::{Receiver, RecvTimeoutError, TryRecvError},
    thread::JoinHandle,
    time::{Duration, Instant},
};

use serde_json::{Value, json};

use super::{
    ChildJob, CollectorError, ProtocolRead, configure_process_group, sanitize_protocol_message,
    stdio_transport::{StderrCapture, spawn_json_line_reader, write_json_line},
};

pub mod types;
pub use types::*;

pub mod server;
pub use server::*;

pub mod tool_normalize;
pub use tool_normalize::*;

pub mod protocol;
pub use protocol::*;

#[cfg(test)]
mod tests;
