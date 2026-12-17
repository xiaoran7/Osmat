use super::*;
use rand_core::{OsRng, RngCore};
use zeroize::Zeroizing;

pub(crate) const LOCAL_SESSION_COOKIE: &str = "agenthub_local_session";
pub(crate) const LOCAL_TOKEN_FILENAME: &str = "local-web.token";

const UNLOCK_JS: &str = r#"(function () {
  var form = document.getElementById("unlockForm");
  var input = document.getElementById("tokenInput");
  var msg = document.getElementById("unlockError");
  if (!form || !input) return;
  form.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var token = (input.value || "").trim();
    if (!token) {
      if (msg) { msg.textContent = "请输入访问令牌"; msg.hidden = false; }
      return;
    }
    fetch("/auth/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({ token: token })
    }).then(function (res) {
      if (res.ok) {
        window.location.replace("/");
      } else if (msg) {
        msg.textContent = "访问令牌无效，请检查 local-web.token 后重试";
        msg.hidden = false;
      }
    }).catch(function () {
      form.submit();
    });
  });
})();
"#;

pub(crate) struct LocalWebAuth {
    token: Zeroizing<String>,
    session_secret: Zeroizing<String>,
}

pub(crate) fn token_path_for_identity(identity_path: &Path) -> PathBuf {
    identity_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .join(LOCAL_TOKEN_FILENAME)
}

fn generate_random_hex_32() -> Zeroizing<String> {
    let mut raw = [0u8; 32];
    OsRng.fill_bytes(&mut raw);
    let hex_str = Zeroizing::new(hex::encode(raw));
    zeroize::Zeroize::zeroize(&mut raw);
    hex_str
}

impl LocalWebAuth {
    pub(crate) fn init(identity_path: &Path, configured_token: Option<&str>) -> Self {
        let token = match configured_token.map(str::trim).filter(|s| !s.is_empty()) {
            Some(explicit) => Zeroizing::new(explicit.to_owned()),
            None => generate_random_hex_32(),
        };
        let session_secret = generate_random_hex_32();
        let token_path = token_path_for_identity(identity_path);
        let mut disk_bytes = Zeroizing::new(Vec::with_capacity(token.len() + 1));
        disk_bytes.extend_from_slice(token.as_bytes());
        disk_bytes.push(b'\n');
        if let Err(err) =
            crate::device::write_private_file(&token_path, &disk_bytes, ".local-web-token-", true)
        {
            eprintln!(
                "[AgentHub] Warning: failed to persist local web auth token at {}: {err} (continuing in-memory only)",
                token_path.display()
            );
        }
        Self {
            token,
            session_secret,
        }
    }

    pub(crate) fn bootstrap_url(&self, port: u16) -> String {
        format!(
            "http://127.0.0.1:{port}/auth/bootstrap?token={}",
            *self.token
        )
    }

    pub(crate) fn has_valid_session_cookie(&self, headers: &HashMap<String, String>) -> bool {
        let Some(raw_cookie) = headers.get("cookie") else {
            return false;
        };
        for part in raw_cookie.split(';') {
            if let Some((name, value)) = part.trim().split_once('=')
                && name.trim() == LOCAL_SESSION_COOKIE
                && constant_time_eq(value.trim(), &self.session_secret)
            {
                return true;
            }
        }
        false
    }

    pub(crate) fn has_valid_bearer(&self, headers: &HashMap<String, String>) -> bool {
        let Some(raw_auth) = headers.get("authorization") else {
            return false;
        };
        let trimmed = raw_auth.trim();
        let Some(rest) = trimmed
            .get(..7)
            .filter(|p| p.eq_ignore_ascii_case("bearer "))
            .and_then(|_| trimmed.get(7..))
        else {
            return false;
        };
        let candidate = rest.trim();
        !candidate.is_empty() && constant_time_eq(candidate, &self.token)
    }

    pub(crate) fn is_authorized(&self, headers: &HashMap<String, String>) -> bool {
        self.has_valid_session_cookie(headers) || self.has_valid_bearer(headers)
    }

    fn session_set_cookie_header(&self) -> String {
        format!(
            "Set-Cookie: {LOCAL_SESSION_COOKIE}={}; HttpOnly; SameSite=Strict; Path=/\r\n",
            *self.session_secret
        )
    }

    pub(crate) fn handle_auth_route(
        &self,
        stream: &mut TcpStream,
        method: &str,
        path: &str,
        query: &HashMap<String, String>,
        headers: &HashMap<String, String>,
        body: &[u8],
    ) -> anyhow::Result<bool> {
        match (method, path) {
            ("GET", "/auth/unlock.js") => {
                send_response(
                    stream,
                    200,
                    "OK",
                    "text/javascript; charset=utf-8",
                    UNLOCK_JS.as_bytes(),
                    Some("no-store"),
                )?;
                Ok(true)
            }
            ("GET", "/auth/bootstrap") => {
                let supplied = query.get("token").map(String::as_str).unwrap_or("").trim();
                if !supplied.is_empty() && constant_time_eq(supplied, &self.token) {
                    let set_cookie = self.session_set_cookie_header();
                    let raw = format!(
                        "HTTP/1.1 302 Found\r\nLocation: /\r\n{set_cookie}Cache-Control: no-store\r\n{SECURITY_HEADERS}Content-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    stream.write_all(raw.as_bytes())?;
                    stream.flush()?;
                    let _ = stream.shutdown(std::net::Shutdown::Write);
                } else {
                    send_unauthorized_json(stream)?;
                }
                Ok(true)
            }
            ("POST", "/auth/unlock") => {
                let is_json = is_json_content_type(headers.get("content-type").map(String::as_str));
                let supplied = if is_json {
                    serde_json::from_slice::<Value>(body)
                        .ok()
                        .and_then(|v| v.get("token").and_then(Value::as_str).map(str::to_owned))
                        .unwrap_or_default()
                } else {
                    let form_str = String::from_utf8_lossy(body);
                    let (_, form_map) = parse_path_and_query(&format!("/?{form_str}"));
                    form_map.get("token").cloned().unwrap_or_default()
                };
                let supplied_trimmed = supplied.trim();
                if !supplied_trimmed.is_empty() && constant_time_eq(supplied_trimmed, &self.token) {
                    let set_cookie = self.session_set_cookie_header();
                    if is_json {
                        let ok_body = br#"{"ok":true}"#;
                        let raw = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{set_cookie}Cache-Control: no-store\r\n{SECURITY_HEADERS}Connection: close\r\n\r\n",
                            ok_body.len()
                        );
                        stream.write_all(raw.as_bytes())?;
                        stream.write_all(ok_body)?;
                    } else {
                        let raw = format!(
                            "HTTP/1.1 302 Found\r\nLocation: /\r\n{set_cookie}Cache-Control: no-store\r\n{SECURITY_HEADERS}Content-Length: 0\r\nConnection: close\r\n\r\n"
                        );
                        stream.write_all(raw.as_bytes())?;
                    }
                    stream.flush()?;
                    let _ = stream.shutdown(std::net::Shutdown::Write);
                } else if !is_json
                    && headers
                        .get("accept")
                        .is_some_and(|a| a.to_ascii_lowercase().contains("text/html"))
                {
                    let html = render_unlock_html(true);
                    send_response(
                        stream,
                        401,
                        "Unauthorized",
                        "text/html; charset=utf-8",
                        html.as_bytes(),
                        Some("no-store"),
                    )?;
                } else {
                    send_unauthorized_json(stream)?;
                }
                Ok(true)
            }
            _ => Ok(false),
        }
    }
}

pub(crate) fn send_unauthorized_json(stream: &mut TcpStream) -> anyhow::Result<()> {
    send_response(
        stream,
        401,
        "Unauthorized",
        "application/json",
        br#"{"error":"unauthorized"}"#,
        Some("no-store"),
    )
}

pub(crate) fn render_unlock_html(show_error: bool) -> String {
    let err_attr = if show_error { "" } else { " hidden" };
    format!(
        r#"<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>AgentHub 本地控制台解锁</title>
  <link rel="icon" href="/favicon.ico">
  <style>
    :root {{
      color-scheme: light dark;
      --bg: #f4f7f5;
      --card: #ffffff;
      --border: #dce5e0;
      --fg: #16221c;
      --muted: #51635a;
      --input-bg: #ffffff;
      --input-border: #c5d4cd;
      --accent: #267861;
      --accent-hover: #1d5e4c;
      --accent-fg: #ffffff;
      --accent-ring: rgba(38, 120, 97, 0.2);
      --danger: #c9424b;
      --code-bg: #edf3f0;
    }}
    @media (prefers-color-scheme: dark) {{
      :root {{
        --bg: #0f1110;
        --card: #171a18;
        --border: #272e2a;
        --fg: #f4f5f3;
        --muted: #98a39d;
        --input-bg: #111412;
        --input-border: #344039;
        --accent: #5cb870;
        --accent-hover: #73cd94;
        --accent-fg: #0b1710;
        --accent-ring: rgba(92, 184, 112, 0.26);
        --danger: #ff7a7e;
        --code-bg: #1f2421;
      }}
    }}
    body {{
      margin: 0; min-height: 100dvh; display: flex; align-items: center; justify-content: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
      background: var(--bg); color: var(--fg);
    }}
    .card {{
      width: min(416px, calc(100vw - 32px)); padding: 28px 26px; border-radius: 16px;
      background: var(--card); border: 1px solid var(--border); box-sizing: border-box;
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.08);
    }}
    h1 {{ margin: 0 0 8px; font-size: 18px; font-weight: 650; letter-spacing: -0.01em; }}
    p {{ margin: 0 0 18px; font-size: 13px; line-height: 1.65; color: var(--muted); }}
    code {{
      font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px;
      padding: 1px 5px; border-radius: 4px; background: var(--code-bg); color: var(--fg);
    }}
    input {{
      width: 100%; min-height: 42px; padding: 10px 12px; border-radius: 10px;
      border: 1px solid var(--input-border); background: var(--input-bg); color: var(--fg);
      font-size: 13.5px; box-sizing: border-box; margin-bottom: 12px;
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }}
    input:focus {{
      outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-ring);
    }}
    button {{
      width: 100%; min-height: 42px; padding: 10px 14px; border-radius: 10px; border: none; cursor: pointer;
      background: var(--accent); color: var(--accent-fg); font-size: 14px; font-weight: 600;
      transition: background-color 0.15s ease, transform 0.12s ease;
    }}
    button:hover {{ background: var(--accent-hover); }}
    button:focus-visible {{ outline: 2px solid var(--accent); outline-offset: 2px; }}
    .err {{ margin-top: 10px; font-size: 12.5px; color: var(--danger); }}
  </style>
  <script src="/auth/unlock.js" defer></script>
</head>
<body>
  <main class="card">
    <h1>解锁 AgentHub 本地控制台</h1>
    <p>为防止本机多用户越权访问，请从当前用户配置目录下的 <code>local-web.token</code> 文件复制访问令牌（或通过系统托盘直接打开自动认证）。</p>
    <form id="unlockForm" method="POST" action="/auth/unlock" autocomplete="off">
      <input id="tokenInput" name="token" type="password" placeholder="粘贴 64 位访问令牌" required autofocus>
      <button type="submit">验证并进入控制台</button>
      <div id="unlockError" class="err"{err_attr}>访问令牌无效，请检查 local-web.token 后重试</div>
    </form>
  </main>
</body>
</html>"#
    )
}
