use crate::{
    collectors::CodexAppServer,
    device::DeviceIdentity,
    remote_host::{
        CommandReceipt, HostEvent, NativeSessionHost, NativeTransport, RemoteCommand,
        SessionBinding,
    },
    remote_journal::{DurableHost, EventsAfter, JournalSnapshot, RemoteJournal},
};
use anyhow::{Result, bail};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    net::TcpStream,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering},
        mpsc::{self, Receiver, SyncSender},
    },
    thread,
    time::{Duration, Instant},
};
use tungstenite::{Message, WebSocket, stream::MaybeTlsStream};

pub mod local_channel;
pub use local_channel::*;

pub mod remote_control;
pub use remote_control::*;

pub mod remote_runner;
pub use remote_runner::*;

pub(crate) mod connection;
pub(crate) use connection::*;

pub(crate) mod endpoints;
pub(crate) use endpoints::*;

mod net_wake;
use net_wake::*;

pub(crate) mod network_loop;
pub(crate) use network_loop::*;
mod outbound_lanes;
use outbound_lanes::*;
pub(crate) mod agent_probe;
use agent_probe::*;
pub(crate) mod fs_guard;
pub(crate) mod subagent_wire;
pub(crate) use fs_guard::*;
mod lazy_worker;
use lazy_worker::LazySingleWorker;
mod fs_commands;
use fs_commands::*;
mod insights_commands;
use insights_commands::*;
mod host_rpc;
use host_rpc::*;
mod desktop_stream;
#[cfg(windows)]
mod host_desktop_win;
mod plugin_commands;
use plugin_commands::*;
mod network_events;
use network_events::*;
mod catalog_worker;
use catalog_worker::*;

pub(crate) mod refresh;
use refresh::*;

#[cfg(test)]
mod tests;
