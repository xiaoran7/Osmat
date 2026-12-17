pub mod types;
pub use types::*;

pub mod detail_inspect;

pub mod builder;
pub use builder::*;

#[cfg(any(all(target_os = "windows", feature = "desktop-ui"), test))]
#[cfg_attr(
    not(all(target_os = "windows", feature = "desktop-ui")),
    allow(dead_code)
)]
#[allow(unused_imports)]
pub(crate) mod theme;
#[cfg(any(all(target_os = "windows", feature = "desktop-ui"), test))]
#[allow(unused_imports)]
pub(crate) use theme::*;

#[cfg(any(all(target_os = "windows", feature = "desktop-ui"), test))]
#[cfg_attr(
    not(all(target_os = "windows", feature = "desktop-ui")),
    allow(dead_code)
)]
#[allow(unused_imports)]
pub(crate) mod layout;
#[cfg(any(all(target_os = "windows", feature = "desktop-ui"), test))]
#[allow(unused_imports)]
pub(crate) use layout::*;

#[cfg(any(all(target_os = "windows", feature = "desktop-ui"), test))]
#[cfg_attr(
    not(all(target_os = "windows", feature = "desktop-ui")),
    allow(dead_code)
)]
#[allow(unused_imports)]
pub(crate) mod nav;
#[cfg(any(all(target_os = "windows", feature = "desktop-ui"), test))]
#[allow(unused_imports)]
pub(crate) use nav::*;

#[cfg(all(target_os = "windows", feature = "desktop-ui"))]
#[allow(unused_imports)]
pub(crate) mod raster;
#[cfg(all(target_os = "windows", feature = "desktop-ui"))]
#[allow(unused_imports)]
pub(crate) use raster::*;

#[cfg(all(target_os = "windows", feature = "desktop-ui"))]
#[allow(unused_imports)]
pub(crate) mod icons;
#[cfg(all(target_os = "windows", feature = "desktop-ui"))]
#[allow(unused_imports)]
pub(crate) use icons::*;

#[cfg(all(target_os = "windows", feature = "desktop-ui"))]
pub mod win32;
#[cfg(all(target_os = "windows", feature = "desktop-ui"))]
pub use win32::{closed_within, hide, hide_if_clicked_away, is_visible, show, shown_within};

#[cfg(not(all(target_os = "windows", feature = "desktop-ui")))]
#[allow(dead_code)]
pub fn is_visible() -> bool {
    false
}

#[cfg(test)]
mod tests;
