//! Desktop capture. Full screen uses DXGI Desktop Duplication with GPU scaling
//! and NV12 conversion; single windows and hosts without duplication (RDP,
//! rotated or virtual displays) read pixels through GDI.

use super::{
    super::*,
    background::Background,
    convert::bgra_to_nv12,
    gdi_win::{self, GdiSurface},
};
use windows::{
    Win32::{
        Foundation::HMODULE,
        Graphics::{
            Direct3D::D3D_DRIVER_TYPE_UNKNOWN,
            Direct3D11::*,
            Dxgi::{
                Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_NV12, DXGI_SAMPLE_DESC},
                CreateDXGIFactory1, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT,
                DXGI_OUTDUPL_FRAME_INFO, IDXGIAdapter1, IDXGIFactory1, IDXGIOutput1,
                IDXGIOutputDuplication,
            },
        },
    },
    core::Interface,
};

const ROTATED_OUTPUT: &str = "rotated_output";
const RECOVER_EVERY: Duration = Duration::from_millis(500);

/// Rows of an NV12 picture as mapped from the GPU.
struct Converter {
    source: (u32, u32),
    target: (u32, u32),
    processor: ID3D11VideoProcessor,
    input: ID3D11VideoProcessorInputView,
    output: ID3D11VideoProcessorOutputView,
    nv12: ID3D11Texture2D,
    staging: ID3D11Texture2D,
}

struct Duplicator {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    duplication: Option<IDXGIOutputDuplication>,
    retry_at: Instant,
    latest: Option<ID3D11Texture2D>,
    size: (u32, u32),
    converter: Option<Converter>,
    gpu_convert: bool,
    /// CPU-readable copy of `latest`, used when the GPU cannot convert.
    readback: Option<ID3D11Texture2D>,
}

impl Duplicator {
    fn new() -> Result<Self> {
        unsafe {
            let factory: IDXGIFactory1 = CreateDXGIFactory1()?;
            let (adapter, output) = primary_output(&factory)?;
            let (mut device, mut context) = (None, None);
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
            .or_else(|_| {
                D3D11CreateDevice(
                    &adapter,
                    D3D_DRIVER_TYPE_UNKNOWN,
                    HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    None,
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    None,
                    Some(&mut context),
                )
            })?;
            let device = device.ok_or_else(|| anyhow::anyhow!("d3d11_device_missing"))?;
            let duplication = output.DuplicateOutput(&device)?;
            Ok(Self {
                context: context.ok_or_else(|| anyhow::anyhow!("d3d11_context_missing"))?,
                device,
                duplication: Some(duplication),
                retry_at: Instant::now(),
                latest: None,
                size: (0, 0),
                converter: None,
                gpu_convert: true,
                readback: None,
            })
        }
    }

    fn poll(&mut self, timeout: Duration) -> Result<Option<Duration>> {
        let Some(duplication) = self.duplication.clone() else {
            // UAC prompts and mode switches revoke duplication for a while.
            thread::sleep(timeout);
            if Instant::now() >= self.retry_at {
                self.retry_at = Instant::now() + RECOVER_EVERY;
                // The display may have changed mode, so nothing old is reused.
                match Self::new() {
                    Ok(fresh) => *self = fresh,
                    // Reconnecting picks the GDI path, which handles rotation.
                    Err(error) if error.to_string() == ROTATED_OUTPUT => return Err(error),
                    Err(_) => {}
                }
            }
            return Ok(None);
        };
        unsafe {
            let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut resource = None;
            match duplication.AcquireNextFrame(timeout.as_millis() as u32, &mut info, &mut resource)
            {
                Ok(()) => {}
                Err(error) if error.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(None),
                Err(error) if error.code() == DXGI_ERROR_ACCESS_LOST => {
                    self.duplication = None;
                    return Ok(None);
                }
                Err(error) => return Err(error.into()),
            }
            let begun = Instant::now();
            // Pointer-only updates carry no new desktop image.
            let changed = info.LastPresentTime != 0 || self.latest.is_none();
            let copied = match resource.filter(|_| changed) {
                Some(resource) => resource
                    .cast()
                    .map_err(Into::into)
                    .and_then(|t| self.keep(&t)),
                None => Ok(()),
            };
            let _ = duplication.ReleaseFrame();
            copied.map(|()| changed.then(|| begun.elapsed()))
        }
    }

    unsafe fn keep(&mut self, frame: &ID3D11Texture2D) -> Result<()> {
        unsafe {
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            frame.GetDesc(&mut desc);
            let size = (desc.Width, desc.Height);
            let latest = match self.latest.take().filter(|_| self.size == size) {
                Some(latest) => latest,
                None => {
                    self.size = size;
                    self.converter = None;
                    self.readback = None;
                    self.texture(
                        size,
                        desc.Format,
                        D3D11_USAGE_DEFAULT,
                        D3D11_BIND_RENDER_TARGET.0 as u32 | D3D11_BIND_SHADER_RESOURCE.0 as u32,
                    )?
                }
            };
            self.context.CopyResource(&latest, frame);
            self.latest = Some(latest);
        }
        Ok(())
    }

    unsafe fn texture(
        &self,
        size: (u32, u32),
        format: windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT,
        usage: D3D11_USAGE,
        bind: u32,
    ) -> Result<ID3D11Texture2D> {
        let desc = D3D11_TEXTURE2D_DESC {
            Width: size.0,
            Height: size.1,
            MipLevels: 1,
            ArraySize: 1,
            Format: format,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: usage,
            BindFlags: bind,
            CPUAccessFlags: if usage == D3D11_USAGE_STAGING {
                D3D11_CPU_ACCESS_READ.0 as u32
            } else {
                0
            },
            MiscFlags: 0,
        };
        let mut texture = None;
        unsafe {
            self.device
                .CreateTexture2D(&desc, None, Some(&mut texture))?
        };
        texture.ok_or_else(|| anyhow::anyhow!("d3d11_texture_missing"))
    }

    fn read_nv12(&mut self, target: (u32, u32), out: &mut Vec<u8>) -> Result<()> {
        if self.gpu_convert {
            match unsafe { self.convert_on_gpu(target, out) } {
                Ok(()) => return Ok(()),
                Err(error) => {
                    eprintln!(
                        "{{\"code\":\"desktop_gpu_convert_unavailable\",\"reason\":\"{error}\"}}"
                    );
                    self.gpu_convert = false;
                    self.converter = None;
                }
            }
        }
        unsafe {
            let latest = self
                .latest
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("no_desktop_frame"))?;
            let staging = match self.readback.take() {
                Some(staging) => staging,
                None => self.texture(
                    self.size,
                    DXGI_FORMAT_B8G8R8A8_UNORM,
                    D3D11_USAGE_STAGING,
                    0,
                )?,
            };
            self.context.CopyResource(&staging, latest);
            let mut map = D3D11_MAPPED_SUBRESOURCE::default();
            self.context
                .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut map))?;
            let stride = map.RowPitch as usize;
            let bgra =
                std::slice::from_raw_parts(map.pData.cast::<u8>(), stride * self.size.1 as usize);
            bgra_to_nv12(bgra, stride, self.size, target, out);
            self.context.Unmap(&staging, 0);
            self.readback = Some(staging);
        }
        Ok(())
    }

    unsafe fn build_converter(&self, target: (u32, u32)) -> Result<Converter> {
        let video: ID3D11VideoDevice = self.device.cast()?;
        let video_context: ID3D11VideoContext = self.context.cast()?;
        let missing = || anyhow::anyhow!("video_view_missing");
        let latest = self
            .latest
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("no_desktop_frame"))?;
        unsafe {
            let desc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                InputWidth: self.size.0,
                InputHeight: self.size.1,
                OutputWidth: target.0,
                OutputHeight: target.1,
                Usage: D3D11_VIDEO_USAGE_OPTIMAL_SPEED,
                ..Default::default()
            };
            let enumerator = video.CreateVideoProcessorEnumerator(&desc)?;
            let processor = video.CreateVideoProcessor(&enumerator, 0)?;
            let nv12 = self.texture(
                target,
                DXGI_FORMAT_NV12,
                D3D11_USAGE_DEFAULT,
                D3D11_BIND_RENDER_TARGET.0 as u32,
            )?;
            let staging = self.texture(target, DXGI_FORMAT_NV12, D3D11_USAGE_STAGING, 0)?;
            let (mut input, mut output) = (None, None);
            video.CreateVideoProcessorInputView(
                latest,
                &enumerator,
                &D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                    FourCC: 0,
                    ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                    ..Default::default()
                },
                Some(&mut input),
            )?;
            video.CreateVideoProcessorOutputView(
                &nv12,
                &enumerator,
                &D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                    ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                    ..Default::default()
                },
                Some(&mut output),
            )?;
            // Full-range RGB in, BT.709 studio-range YCbCr out.
            const RGB_FULL: u32 = 0;
            const BT709_STUDIO: u32 = (1 << 2) | (1 << 4);
            let space = |bits| D3D11_VIDEO_PROCESSOR_COLOR_SPACE { _bitfield: bits };
            video_context.VideoProcessorSetStreamColorSpace(&processor, 0, &space(RGB_FULL));
            video_context.VideoProcessorSetOutputColorSpace(&processor, &space(BT709_STUDIO));
            Ok(Converter {
                source: self.size,
                target,
                processor,
                input: input.ok_or_else(missing)?,
                output: output.ok_or_else(missing)?,
                nv12,
                staging,
            })
        }
    }

    unsafe fn convert_on_gpu(&mut self, target: (u32, u32), out: &mut Vec<u8>) -> Result<()> {
        let stale = |c: &Converter| c.source != self.size || c.target != target;
        if self.converter.as_ref().is_none_or(stale) {
            self.converter = Some(unsafe { self.build_converter(target)? });
        }
        let converter = self.converter.as_ref().expect("converter was just built");
        let video_context: ID3D11VideoContext = self.context.cast()?;
        unsafe {
            let mut stream = D3D11_VIDEO_PROCESSOR_STREAM {
                Enable: true.into(),
                pInputSurface: std::mem::ManuallyDrop::new(Some(converter.input.clone())),
                ..Default::default()
            };
            let blit = video_context.VideoProcessorBlt(
                &converter.processor,
                &converter.output,
                0,
                std::slice::from_ref(&stream),
            );
            std::mem::ManuallyDrop::drop(&mut stream.pInputSurface);
            blit?;
            self.context
                .CopyResource(&converter.staging, &converter.nv12);
            let mut map = D3D11_MAPPED_SUBRESOURCE::default();
            self.context
                .Map(&converter.staging, 0, D3D11_MAP_READ, 0, Some(&mut map))?;
            let (width, height) = (target.0 as usize, target.1 as usize);
            let stride = map.RowPitch as usize;
            let rows = height + height / 2;
            let mapped = std::slice::from_raw_parts(map.pData.cast::<u8>(), stride * rows);
            out.clear();
            for row in mapped.chunks_exact(stride) {
                out.extend_from_slice(&row[..width]);
            }
            self.context.Unmap(&converter.staging, 0);
        }
        Ok(())
    }
}

/// The primary monitor is the one at the virtual desktop origin.
unsafe fn primary_output(factory: &IDXGIFactory1) -> Result<(IDXGIAdapter1, IDXGIOutput1)> {
    use windows::Win32::Graphics::Dxgi::Common::{
        DXGI_MODE_ROTATION_IDENTITY, DXGI_MODE_ROTATION_UNSPECIFIED,
    };
    unsafe {
        for a in 0.. {
            let Ok(adapter) = factory.EnumAdapters1(a) else {
                break;
            };
            for o in 0.. {
                let Ok(output) = adapter.EnumOutputs(o) else {
                    break;
                };
                let desc = output.GetDesc()?;
                let origin = desc.DesktopCoordinates;
                if desc.AttachedToDesktop.as_bool() && origin.left == 0 && origin.top == 0 {
                    if desc.Rotation != DXGI_MODE_ROTATION_IDENTITY
                        && desc.Rotation != DXGI_MODE_ROTATION_UNSPECIFIED
                    {
                        bail!(ROTATED_OUTPUT);
                    }
                    return Ok((adapter, output.cast()?));
                }
            }
        }
    }
    bail!("primary_output_missing")
}

struct Picture {
    size: (u32, u32),
    pixels: Arc<Vec<u8>>,
    took: Duration,
}

/// Compares whole pictures, so a single changed glyph is never missed.
struct GdiGrabber {
    hwnd: usize,
    surface: Option<GdiSurface>,
    current: Arc<Vec<u8>>,
    /// The picture before `current`, reused once the encoder has let go of it.
    spare: Arc<Vec<u8>>,
}

impl GdiGrabber {
    fn new(hwnd: usize) -> Self {
        Self {
            hwnd,
            surface: None,
            current: Default::default(),
            spare: Default::default(),
        }
    }

    /// `None` when nothing changed.
    fn grab(&mut self) -> Result<Option<Picture>, String> {
        let begun = Instant::now();
        let size = GdiSurface::source_size(self.hwnd)?;
        // Leaves a stuck window alone, so its capture thread can still exit.
        if self.hwnd != 0 && !gdi_win::responds(self.hwnd) {
            return Ok(None);
        }
        let resized = self.surface.as_ref().is_none_or(|s| s.size() != size);
        if resized {
            self.surface = Some(GdiSurface::new(size)?);
        }
        let surface = self.surface.as_mut().expect("surface was just built");
        let pixels = surface.grab(self.hwnd)?;
        if !resized && *self.current == pixels {
            return Ok(None);
        }
        std::mem::swap(&mut self.current, &mut self.spare);
        match Arc::get_mut(&mut self.current) {
            Some(buffer) => {
                buffer.clear();
                buffer.extend_from_slice(pixels);
            }
            None => self.current = Arc::new(pixels.to_vec()),
        }
        Ok(Some(Picture {
            size,
            pixels: Arc::clone(&self.current),
            took: begun.elapsed(),
        }))
    }
}

/// Longer than a normal grab: giving up early looks like an unchanged picture,
/// and the stream would resend the old one ahead of the new one.
const GRAB_WAIT: Duration = Duration::from_millis(100);

/// `PrintWindow` can wait on the captured window for as long as it hangs.
struct GdiCapture {
    grabber: Background<Result<Option<Picture>, String>>,
    latest: Option<Picture>,
}

impl GdiCapture {
    fn new(hwnd: usize) -> Self {
        Self {
            grabber: Background::spawn(move || {
                let mut grabber = GdiGrabber::new(hwnd);
                move || grabber.grab()
            }),
            latest: None,
        }
    }

    fn poll(&mut self, timeout: Duration) -> Result<Option<Duration>> {
        let Some(grabbed) = self.grabber.poll(GRAB_WAIT)? else {
            return Ok(None);
        };
        let Some(picture) = grabbed.map_err(|code| anyhow::anyhow!(code))? else {
            thread::sleep(timeout);
            return Ok(None);
        };
        let took = picture.took;
        self.latest = Some(picture);
        Ok(Some(took))
    }
}

enum Source {
    Duplication(Box<Duplicator>),
    Gdi(GdiCapture),
}

pub(super) struct DesktopCapture(Source);

impl DesktopCapture {
    pub(super) fn new(hwnd: usize) -> Self {
        if hwnd == 0 {
            match Duplicator::new() {
                Ok(duplicator) => return Self(Source::Duplication(Box::new(duplicator))),
                Err(error) => {
                    eprintln!(
                        "{{\"code\":\"desktop_duplication_unavailable\",\"reason\":\"{error}\"}}"
                    )
                }
            }
        }
        Self(Source::Gdi(GdiCapture::new(hwnd)))
    }

    pub(super) fn poll(&mut self, timeout: Duration) -> Result<Option<Duration>> {
        match &mut self.0 {
            Source::Duplication(duplicator) => duplicator.poll(timeout),
            Source::Gdi(gdi) => gdi.poll(timeout),
        }
    }

    pub(super) fn size(&self) -> (u32, u32) {
        match &self.0 {
            Source::Duplication(duplicator) => duplicator.size,
            Source::Gdi(gdi) => gdi.latest.as_ref().map_or((0, 0), |p| p.size),
        }
    }

    pub(super) fn read_nv12(&mut self, target: (u32, u32), out: &mut Vec<u8>) -> Result<()> {
        match &mut self.0 {
            Source::Duplication(duplicator) => duplicator.read_nv12(target, out),
            Source::Gdi(gdi) => {
                let picture = gdi
                    .latest
                    .as_ref()
                    .ok_or_else(|| anyhow::anyhow!("picture_missing"))?;
                let size = picture.size;
                bgra_to_nv12(&picture.pixels, size.0 as usize * 4, size, target, out);
                Ok(())
            }
        }
    }
}
