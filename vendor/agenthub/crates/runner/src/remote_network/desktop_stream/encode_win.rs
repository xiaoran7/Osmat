//! H.264 through Media Foundation: hardware encoder first, Microsoft's software
//! encoder otherwise. `mfplat.dll` is resolved at runtime because Windows N and
//! Server ship without it and a static import would stop the Runner starting.

use super::{super::*, EncodeSpec, Pipeline, capture_win::DesktopCapture};
use std::{ffi::c_void, mem::ManuallyDrop, sync::OnceLock};
use windows::{
    Win32::{
        Media::MediaFoundation::*,
        System::{
            Com::{COINIT_MULTITHREADED, CoInitializeEx, CoTaskMemFree, CoUninitialize},
            LibraryLoader::{GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW},
            Variant::VARIANT,
        },
    },
    core::{GUID, HRESULT, Interface, PCSTR, s, w},
};

const AV_LOW_LATENCY_MODE: GUID = GUID::from_u128(0x9c27891a_ed7a_40e1_88e8_b22727a024ee);
/// How long one picture may take before its output is left for the next call.
const OUTPUT_WAIT: Duration = Duration::from_millis(50);
/// Asked for less than this on busy content, the software encoder overspends,
/// falls into debt and then emits up to several times the request for good.
const SOFTWARE_BUSY_BITS_PER_PIXEL: f64 = 0.05;
/// Pictures over which the software encoder's output is judged.
const JUDGE_EVERY: u32 = 15;
/// Seconds between two rebuilds for overspending; each costs a keyframe.
const REBUILD_EVERY: u32 = 4;
/// Consecutive silent pictures after which an encoder counts as broken.
const MAX_SILENT_PICTURES: u32 = 30;

type Symbol = unsafe extern "system" fn() -> isize;
type CreateObject = unsafe extern "system" fn(*mut *mut c_void) -> HRESULT;

type CreateBuffer = unsafe extern "system" fn(u32, *mut *mut c_void) -> HRESULT;
type EnumerateTransforms = unsafe extern "system" fn(
    GUID,
    u32,
    *const MFT_REGISTER_TYPE_INFO,
    *const MFT_REGISTER_TYPE_INFO,
    *mut *mut Option<IMFActivate>,
    *mut u32,
) -> HRESULT;

struct MediaFoundation {
    create_sample: CreateObject,
    create_media_type: CreateObject,
    create_buffer: CreateBuffer,
    enumerate: EnumerateTransforms,
}

impl MediaFoundation {
    fn get() -> Result<&'static Self> {
        static LOADED: OnceLock<Option<MediaFoundation>> = OnceLock::new();
        LOADED
            .get_or_init(|| unsafe { Self::load() })
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("media_foundation_unavailable"))
    }

    unsafe fn load() -> Option<Self> {
        unsafe {
            let library =
                LoadLibraryExW(w!("mfplat.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
            let symbol = |name: PCSTR| GetProcAddress(library, name);
            let startup: unsafe extern "system" fn(u32, u32) -> HRESULT =
                std::mem::transmute(symbol(s!("MFStartup"))?);
            startup(MF_VERSION, MFSTARTUP_LITE).ok().ok()?;
            Some(Self {
                create_sample: std::mem::transmute::<Symbol, CreateObject>(symbol(s!(
                    "MFCreateSample"
                ))?),
                create_media_type: std::mem::transmute::<Symbol, CreateObject>(symbol(s!(
                    "MFCreateMediaType"
                ))?),
                create_buffer: std::mem::transmute::<Symbol, CreateBuffer>(symbol(s!(
                    "MFCreateMemoryBuffer"
                ))?),
                enumerate: std::mem::transmute::<Symbol, EnumerateTransforms>(symbol(s!(
                    "MFTEnumEx"
                ))?),
            })
        }
    }

    fn media_type(&self, subtype: &GUID, spec: &EncodeSpec) -> Result<IMFMediaType> {
        let pair = |high: u32, low: u32| (u64::from(high) << 32) | u64::from(low);
        unsafe {
            let mut raw = std::ptr::null_mut();
            (self.create_media_type)(&mut raw).ok()?;
            let kind = IMFMediaType::from_raw(raw);
            kind.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
            kind.SetGUID(&MF_MT_SUBTYPE, subtype)?;
            kind.SetUINT64(&MF_MT_FRAME_SIZE, pair(spec.width, spec.height))?;
            kind.SetUINT64(&MF_MT_FRAME_RATE, pair(spec.fps, 1))?;
            kind.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pair(1, 1))?;
            kind.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
            kind.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32)?;
            kind.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235.0 as u32)?;
            Ok(kind)
        }
    }

    fn sample(&self, size: u32) -> Result<(IMFSample, IMFMediaBuffer)> {
        unsafe {
            let (mut raw, mut raw_buffer) = (std::ptr::null_mut(), std::ptr::null_mut());
            (self.create_buffer)(size, &mut raw_buffer).ok()?;
            let buffer = IMFMediaBuffer::from_raw(raw_buffer);
            (self.create_sample)(&mut raw).ok()?;
            let sample = IMFSample::from_raw(raw);
            sample.AddBuffer(&buffer)?;
            Ok((sample, buffer))
        }
    }

    fn filled_sample(&self, data: &[u8]) -> Result<IMFSample> {
        let (sample, buffer) = self.sample(data.len() as u32)?;
        unsafe {
            let mut target = std::ptr::null_mut();
            buffer.Lock(&mut target, None, None)?;
            std::ptr::copy_nonoverlapping(data.as_ptr(), target, data.len());
            buffer.Unlock()?;
            buffer.SetCurrentLength(data.len() as u32)?;
        }
        Ok(sample)
    }

    /// Encoders in the order they should be tried.
    fn encoders(&self) -> Vec<(IMFActivate, bool)> {
        let output = MFT_REGISTER_TYPE_INFO {
            guidMajorType: MFMediaType_Video,
            guidSubtype: MFVideoFormat_H264,
        };
        let mut found = Vec::new();
        for (flags, hardware) in [
            (MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER, true),
            (MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER, false),
        ] {
            unsafe {
                let (mut list, mut count) = (std::ptr::null_mut(), 0);
                let status = (self.enumerate)(
                    MFT_CATEGORY_VIDEO_ENCODER,
                    flags.0 as u32,
                    std::ptr::null(),
                    &output,
                    &mut list,
                    &mut count,
                );
                if status.is_err() || list.is_null() {
                    continue;
                }
                for n in 0..count as usize {
                    if let Some(activate) = std::ptr::read(list.add(n)) {
                        found.push((activate, hardware));
                    }
                }
                CoTaskMemFree(Some(list.cast()));
            }
        }
        found
    }
}

pub(super) fn ensure_available() -> Result<(), String> {
    MediaFoundation::get()
        .ok()
        .filter(|mf| !mf.encoders().is_empty())
        .map(|_| ())
        .ok_or_else(|| "h264_encoder_unavailable".to_owned())
}

/// Bitrate for the software encoder. It exceeds the request only while the
/// content is too busy for it, because asking for more then yields fewer bytes.
struct SoftwareRate {
    /// What the counts below were taken for.
    counted: Option<EncodeSpec>,
    /// What the encoder last got.
    asked: u32,
    /// Raised above the request while the content is too busy for it.
    floor: u32,
    pictures: u32,
    bytes: usize,
    since_rebuild: u32,
    /// The least the encoder put out since the last rebuild, zero once it was
    /// out of debt. Another rebuild helps only if the output has grown since.
    least: f64,
}

impl SoftwareRate {
    fn new() -> Self {
        Self {
            counted: None,
            asked: 0,
            floor: 0,
            pictures: 0,
            bytes: 0,
            since_rebuild: u32::MAX,
            least: 0.0,
        }
    }

    /// The bitrate to use, and whether the encoder must be rebuilt to forget
    /// its debt.
    fn next(&mut self, spec: &EncodeSpec) -> (u32, bool) {
        let mut rebuild = false;
        if self.counted.is_none_or(|old| !old.same_format(spec)) {
            self.counted = Some(*spec);
            (self.floor, self.pictures, self.bytes) = (0, 0, 0);
            self.least = 0.0;
        } else if self.pictures >= JUDGE_EVERY {
            let output = self.bytes as f64 * 8.0 * f64::from(spec.fps) / f64::from(self.pictures);
            let pixels = f64::from(spec.width * spec.height) * f64::from(spec.fps);
            let busy = (pixels * SOFTWARE_BUSY_BITS_PER_PIXEL) as u32;
            let asked = f64::from(self.asked);
            // Even a sufficient rate builds up debt when slightly overspent for long.
            let in_debt = output > asked * 1.6;
            let grown = output > self.least * 1.3;
            self.least = if in_debt { self.least.min(output) } else { 0.0 };
            if output > asked * 1.3 {
                if (self.asked < busy || (in_debt && grown))
                    && self.since_rebuild >= REBUILD_EVERY * spec.fps
                {
                    (self.floor, self.since_rebuild, rebuild) = (busy, 0, true);
                    self.least = f64::INFINITY;
                }
            } else if output < asked * 1.05 {
                self.floor = (f64::from(self.floor) * 0.8) as u32;
            }
            (self.pictures, self.bytes) = (0, 0);
        }
        self.asked = self.floor.max(spec.bitrate);
        (self.asked, rebuild)
    }

    fn record(&mut self, units: &[Vec<u8>]) {
        self.pictures += 1;
        self.since_rebuild = self.since_rebuild.saturating_add(1);
        self.bytes += units.iter().map(Vec::len).sum::<usize>();
    }
}

/// Hardware transforms hold a scarce encoder session until shut down, which also
/// makes the next `ActivateObject` build a fresh transform.
struct Activation(IMFActivate);

impl Drop for Activation {
    fn drop(&mut self) {
        let _ = unsafe { self.0.ShutdownObject() };
    }
}

struct Encoder {
    _activation: Activation,
    transform: IMFTransform,
    codec: ICodecAPI,
    /// Present for asynchronous (hardware) transforms.
    events: Option<IMFMediaEventGenerator>,
    input_credits: u32,
    spec: EncodeSpec,
    frame: i64,
    silent: u32,
}

impl Encoder {
    fn new(mf: &MediaFoundation, activate: &IMFActivate, spec: &EncodeSpec) -> Result<Self> {
        unsafe {
            let transform: IMFTransform = activate.ActivateObject()?;
            let activation = Activation(activate.clone());
            let attributes = transform.GetAttributes().ok();
            let is_async = attributes
                .as_ref()
                .and_then(|a| a.GetUINT32(&MF_TRANSFORM_ASYNC).ok())
                == Some(1);
            if is_async && let Some(attributes) = &attributes {
                attributes.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1)?;
            }
            let codec: ICodecAPI = transform.cast()?;
            // Optional tuning: encoders are free to reject any of these.
            for (key, value) in [
                (
                    &CODECAPI_AVEncCommonRateControlMode,
                    eAVEncCommonRateControlMode_CBR.0 as u32,
                ),
                (&CODECAPI_AVEncCommonMeanBitRate, spec.bitrate),
                (&CODECAPI_AVEncCommonQualityVsSpeed, 0),
                (&CODECAPI_AVEncMPVGOPSize, 60 * 60),
                (&CODECAPI_AVEncMPVDefaultBPictureCount, 0),
            ] {
                let _ = codec.SetValue(key, &VARIANT::from(value));
            }
            let _ = codec.SetValue(&AV_LOW_LATENCY_MODE, &VARIANT::from(true));

            let output = mf.media_type(&MFVideoFormat_H264, spec)?;
            output.SetUINT32(&MF_MT_AVG_BITRATE, spec.bitrate)?;
            output.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Main.0 as u32)?;
            transform.SetOutputType(0, &output, 0)?;
            transform.SetInputType(0, &mf.media_type(&MFVideoFormat_NV12, spec)?, 0)?;
            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;
            Ok(Self {
                _activation: activation,
                events: if is_async {
                    Some(transform.cast()?)
                } else {
                    None
                },
                transform,
                codec,
                input_credits: 0,
                spec: *spec,
                frame: 0,
                silent: 0,
            })
        }
    }

    /// Changing the frame rate in place would leave the media type and the sample
    /// times on the old one.
    fn fits(&self, spec: &EncodeSpec) -> bool {
        self.spec.same_format(spec)
    }

    fn encode(
        &mut self,
        mf: &MediaFoundation,
        spec: &EncodeSpec,
        nv12: &[u8],
    ) -> Result<Vec<Vec<u8>>> {
        let mut units = Vec::new();
        unsafe {
            if spec.bitrate != self.spec.bitrate {
                self.codec.SetValue(
                    &CODECAPI_AVEncCommonMeanBitRate,
                    &VARIANT::from(spec.bitrate),
                )?;
                self.spec.bitrate = spec.bitrate;
            }
            if spec.keyframe {
                self.codec
                    .SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &VARIANT::from(1u32))?;
            }
            let sample = mf.filled_sample(nv12)?;
            let duration = 10_000_000 / i64::from(self.spec.fps);
            sample.SetSampleTime(self.frame * duration)?;
            sample.SetSampleDuration(duration)?;
            self.frame += 1;

            let deadline = Instant::now() + OUTPUT_WAIT;
            if self.events.is_some() {
                while self.input_credits == 0 {
                    self.pump_events(mf, &mut units)?;
                    if self.input_credits == 0 {
                        if Instant::now() >= deadline {
                            return self.finish(units);
                        }
                        thread::sleep(Duration::from_micros(300));
                    }
                }
                self.input_credits -= 1;
                self.transform.ProcessInput(0, &sample, 0)?;
                while units.is_empty() && Instant::now() < deadline {
                    self.pump_events(mf, &mut units)?;
                    if units.is_empty() {
                        thread::sleep(Duration::from_micros(300));
                    }
                }
            } else {
                self.transform.ProcessInput(0, &sample, 0)?;
                while let Some(unit) = self.take_output(mf)? {
                    units.push(unit);
                }
            }
        }
        self.finish(units)
    }

    fn finish(&mut self, units: Vec<Vec<u8>>) -> Result<Vec<Vec<u8>>> {
        self.silent = if units.is_empty() { self.silent + 1 } else { 0 };
        if self.silent > MAX_SILENT_PICTURES {
            bail!("encoder_stalled");
        }
        Ok(units)
    }

    unsafe fn pump_events(&mut self, mf: &MediaFoundation, units: &mut Vec<Vec<u8>>) -> Result<()> {
        let Some(events) = self.events.clone() else {
            return Ok(());
        };
        unsafe {
            loop {
                let event = match events.GetEvent(MF_EVENT_FLAG_NO_WAIT) {
                    Ok(event) => event,
                    Err(error) if error.code() == MF_E_NO_EVENTS_AVAILABLE => return Ok(()),
                    Err(error) => return Err(error.into()),
                };
                event.GetStatus()?.ok()?;
                let kind = event.GetType()?;
                if kind == METransformNeedInput.0 as u32 {
                    self.input_credits += 1;
                } else if kind == METransformHaveOutput.0 as u32 {
                    units.extend(self.take_output(mf)?);
                }
            }
        }
    }

    unsafe fn take_output(&mut self, mf: &MediaFoundation) -> Result<Option<Vec<u8>>> {
        unsafe {
            match self.process_output(mf) {
                // An asynchronous transform allows one call per output event.
                Err(error) if is_stream_change(&error) => {
                    let kind = self.transform.GetOutputAvailableType(0, 0)?;
                    self.transform.SetOutputType(0, &kind, 0)?;
                    if self.events.is_some() {
                        return Ok(None);
                    }
                    self.process_output(mf)
                }
                result => result,
            }
        }
    }

    unsafe fn process_output(&mut self, mf: &MediaFoundation) -> Result<Option<Vec<u8>>> {
        unsafe {
            let info = self.transform.GetOutputStreamInfo(0)?;
            let provides = (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0
                | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES.0) as u32;
            let own = if info.dwFlags & provides == 0 {
                let size = info.cbSize.max(self.spec.width * self.spec.height * 3 / 2);
                Some(mf.sample(size)?.0)
            } else {
                None
            };
            let mut output = [MFT_OUTPUT_DATA_BUFFER {
                pSample: ManuallyDrop::new(own),
                ..Default::default()
            }];
            let mut status = 0;
            let result = self.transform.ProcessOutput(0, &mut output, &mut status);
            let [mut output] = output;
            let sample = ManuallyDrop::take(&mut output.pSample);
            ManuallyDrop::drop(&mut output.pEvents);
            match result {
                Ok(()) => {}
                Err(error) if error.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(None),
                Err(error) => return Err(error.into()),
            }
            let Some(sample) = sample else {
                return Ok(None);
            };
            let buffer = sample.ConvertToContiguousBuffer()?;
            let (mut data, mut length) = (std::ptr::null_mut(), 0);
            buffer.Lock(&mut data, None, Some(&mut length))?;
            let unit = if data.is_null() {
                Vec::new()
            } else {
                std::slice::from_raw_parts(data, length as usize).to_vec()
            };
            buffer.Unlock()?;
            Ok(Some(unit))
        }
    }
}

fn is_stream_change(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<windows::core::Error>()
        .is_some_and(|error| error.code() == MF_E_TRANSFORM_STREAM_CHANGE)
}

impl Drop for Encoder {
    fn drop(&mut self) {
        let _ = unsafe {
            self.transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0)
        };
    }
}

struct ComApartment;

impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

pub(super) struct WindowsPipeline {
    capture: DesktopCapture,
    encoder: Option<Encoder>,
    candidates: Vec<(IMFActivate, bool)>,
    software: SoftwareRate,
    nv12: Vec<u8>,
    mf: &'static MediaFoundation,
    // Dropped last: every COM object above belongs to it.
    _com: ComApartment,
}

impl WindowsPipeline {
    pub(super) fn new(hwnd: usize) -> Result<Self> {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok()? };
        let com = ComApartment;
        let mf = MediaFoundation::get()?;
        Ok(Self {
            capture: DesktopCapture::new(hwnd),
            encoder: None,
            candidates: mf.encoders(),
            software: SoftwareRate::new(),
            nv12: Vec::new(),
            mf,
            _com: com,
        })
    }

    /// Falls through to the next encoder when one refuses or stops responding.
    fn try_encode(&mut self, spec: &EncodeSpec) -> Result<Vec<Vec<u8>>> {
        let mut spec = *spec;
        if let Some((_, false)) = self.candidates.first() {
            let (bitrate, rebuild) = self.software.next(&spec);
            spec.bitrate = bitrate;
            if rebuild {
                self.encoder = None;
            }
        }
        let spec = &spec;
        loop {
            if self.encoder.as_ref().is_none_or(|e| !e.fits(spec)) {
                self.encoder = None;
                let Some((activate, _)) = self.candidates.first() else {
                    bail!("h264_encoder_unavailable");
                };
                match Encoder::new(self.mf, activate, spec) {
                    Ok(encoder) => self.encoder = Some(encoder),
                    Err(error) => {
                        self.reject_encoder(&error);
                        continue;
                    }
                }
            }
            let encoder = self.encoder.as_mut().expect("encoder was just built");
            match encoder.encode(self.mf, spec, &self.nv12) {
                Ok(units) => {
                    self.software.record(&units);
                    return Ok(units);
                }
                Err(error) => self.reject_encoder(&error),
            }
        }
    }

    fn reject_encoder(&mut self, error: &anyhow::Error) {
        self.encoder = None;
        let (_, hardware) = self.candidates.remove(0);
        eprintln!(
            "{{\"code\":\"desktop_encoder_rejected\",\"hardware\":{hardware},\"reason\":\"{error}\"}}"
        );
    }
}

impl Pipeline for WindowsPipeline {
    fn set_window(&mut self, hwnd: usize) -> Result<()> {
        self.capture = DesktopCapture::new(hwnd);
        Ok(())
    }

    fn size(&self) -> (u32, u32) {
        self.capture.size()
    }

    fn poll(&mut self, timeout: Duration) -> Result<Option<Duration>> {
        self.capture.poll(timeout)
    }

    fn encode(&mut self, spec: &EncodeSpec) -> Result<Vec<Vec<u8>>> {
        let mut nv12 = std::mem::take(&mut self.nv12);
        let read = self.capture.read_nv12((spec.width, spec.height), &mut nv12);
        self.nv12 = nv12;
        read?;
        self.try_encode(spec)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn software_bitrate_exceeds_the_request_only_on_busy_content() {
        let spec = EncodeSpec {
            width: 640,
            height: 480,
            fps: 60,
            bitrate: 250_000,
            keyframe: false,
        };
        let mut rate = SoftwareRate::new();
        let mut run = |bits_per_second: usize| {
            let mut rebuilds = 0;
            for _ in 0..JUDGE_EVERY * 12 {
                rebuilds += u32::from(rate.next(&spec).1);
                rate.record(&[vec![0; bits_per_second / 8 / 60]]);
            }
            (rate.next(&spec).0, rebuilds)
        };
        assert_eq!(run(2_000_000), (921_600, 1));
        assert_eq!(run(1_150_000), (921_600, 0));
        assert_eq!(run(200_000), (250_000, 0));
    }

    #[test]
    fn software_debt_built_up_later_is_cleared_unless_a_rebuild_did_not_help() {
        let spec = EncodeSpec {
            width: 640,
            height: 480,
            fps: 60,
            bitrate: 250_000,
            keyframe: false,
        };
        let mut rate = SoftwareRate::new();
        let mut run = |bits_per_second: usize, pictures: u32| {
            let mut rebuilds = 0;
            for _ in 0..pictures {
                rebuilds += u32::from(rate.next(&spec).1);
                rate.record(&[vec![0; bits_per_second / 8 / 60]]);
            }
            rebuilds
        };
        assert_eq!(run(2_000_000, REBUILD_EVERY * 60), 1);
        assert_eq!(run(1_260_000, REBUILD_EVERY * 60), 0);
        assert_eq!(run(2_100_000, REBUILD_EVERY * 60 * 4), 1);
    }

    #[test]
    fn software_debt_that_grows_back_after_a_rebuild_is_cleared_again() {
        let spec = EncodeSpec {
            width: 480,
            height: 360,
            fps: 30,
            bitrate: 300_000,
            keyframe: false,
        };
        let mut rate = SoftwareRate::new();
        let mut run = |bits_per_second: usize, pictures: u32| {
            let mut rebuilds = 0;
            for _ in 0..pictures {
                rebuilds += u32::from(rate.next(&spec).1);
                rate.record(&[vec![0; bits_per_second / 8 / 30]]);
            }
            rebuilds
        };
        // Measured: 1.63 times the request after the rebuild, then 2.7 times.
        assert_eq!(run(700_000, JUDGE_EVERY + 1), 1);
        assert_eq!(run(490_000, REBUILD_EVERY * 30), 0);
        assert_eq!(run(800_000, JUDGE_EVERY * 2), 1);
        assert_eq!(run(490_000, REBUILD_EVERY * 30 * 4), 0);
    }

    #[test]
    fn software_bitrate_follows_congestion_cuts() {
        let mut spec = EncodeSpec {
            width: 640,
            height: 480,
            fps: 60,
            bitrate: 4_000_000,
            keyframe: false,
        };
        let mut rate = SoftwareRate::new();
        for bitrate in [4_000_000, 2_000_000, 1_000_000] {
            spec.bitrate = bitrate;
            for _ in 0..JUDGE_EVERY * 2 {
                assert_eq!(rate.next(&spec), (bitrate, false));
                rate.record(&[vec![0; bitrate as usize * 6 / 5 / 8 / 60]]);
            }
        }
    }

    #[test]
    fn an_encoder_that_fails_to_start_is_shut_down() {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok().unwrap() };
        let _com = ComApartment;
        let mf = MediaFoundation::get().unwrap();
        let encoders = mf.encoders();
        let (activate, _) = encoders.last().expect("software encoder");
        let too_small = EncodeSpec {
            width: 2,
            height: 2,
            fps: 60,
            bitrate: 250_000,
            keyframe: false,
        };
        unsafe {
            // Activating again returns the same transform until it is shut down.
            let first: IMFTransform = activate.ActivateObject().unwrap();
            assert!(activate.ActivateObject::<IMFTransform>().unwrap() == first);
            assert!(Encoder::new(mf, activate, &too_small).is_err());
            assert!(activate.ActivateObject::<IMFTransform>().unwrap() != first);
            activate.ShutdownObject().unwrap();
        }
    }

    /// Needs a real desktop: `cargo test desktop_capture_benchmark -- --ignored --nocapture`.
    /// `OSMAT_STREAM_DUMP` writes the bitstream for playback.
    #[test]
    #[ignore = "requires an interactive Windows desktop"]
    fn desktop_capture_benchmark() {
        let mut pipeline = WindowsPipeline::new(0).expect("pipeline");
        let mut dump = Vec::new();
        let (mut pictures, mut changed, mut slowest) = (0u32, 0u32, Duration::ZERO);
        let mut encoding = Duration::ZERO;
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(10) {
            if pipeline
                .poll(Duration::from_millis(8))
                .expect("capture")
                .is_none()
            {
                continue;
            }
            changed += 1;
            let (width, height) = pipeline.size();
            let begun = Instant::now();
            let units = pipeline
                .encode(&EncodeSpec {
                    width: width.min(1920) & !1,
                    height: (height * width.min(1920) / width) & !1,
                    fps: 60,
                    bitrate: 8_000_000,
                    keyframe: pictures == 0,
                })
                .expect("encode");
            encoding += begun.elapsed();
            slowest = slowest.max(begun.elapsed());
            pictures += units.len() as u32;
            dump.extend(units.into_iter().flatten());
        }
        let seconds = started.elapsed().as_secs_f32();
        println!(
            "source={:?} changed={:.1}/s encoded={:.1}/s mean={:?} max={slowest:?} bytes={}",
            pipeline.size(),
            changed as f32 / seconds,
            pictures as f32 / seconds,
            encoding / changed.max(1),
            dump.len()
        );
        if let Ok(path) = std::env::var("OSMAT_STREAM_DUMP") {
            std::fs::write(path, &dump).expect("dump");
        }
        assert!(pictures > 0);
    }
}
