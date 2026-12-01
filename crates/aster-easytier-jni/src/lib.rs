//! JNI surface for `crates/aster-easytier`, consumed by `com.aster.mobile.AsterEasyTier`.
//!
//! The runtime client (`startFromPairLink` / `stop` / `isRunning`) is behind the
//! `runtime` feature so CI can unit-test config rendering without compiling easytier.

use std::net::SocketAddr;

use aster_easytier::{parse_pair_link, render_client_config, ClientHints};
#[cfg(feature = "runtime")]
use aster_easytier::{pick_loopback_port, DEFAULT_LOCAL_PORT};
use jni::objects::{JClass, JString};
use jni::sys::{jboolean, jint, jstring};
use jni::JNIEnv;

const ANDROID_INSTANCE: &str = "aster-android";

fn android_hints() -> ClientHints {
    ClientHints {
        instance_name: ANDROID_INSTANCE.to_string(),
        hostname: ANDROID_INSTANCE.to_string(),
    }
}

fn java_string(env: &mut JNIEnv<'_>, value: &JString<'_>) -> Result<String, String> {
    env.get_string(value)
        .map(|s| s.into())
        .map_err(|err| format!("无法读取字符串参数：{err}"))
}

fn throw(env: &mut JNIEnv<'_>, message: &str) {
    let _ = env.throw_new("java/lang/IllegalStateException", message);
}

fn parse_bind(bind: &str) -> Result<SocketAddr, String> {
    bind.parse::<SocketAddr>()
        .map_err(|_| format!("无效的 bind 地址：{bind}"))
}

/// Render a `--no-tun` client TOML from a pairing link and a bind address (`host:port`).
/// Available without the `runtime` feature.
fn render_from_link(link: &str, bind: &str) -> Result<String, String> {
    let params = parse_pair_link(link).map_err(|err| err.to_string())?;
    let local_bind = parse_bind(bind)?;
    Ok(render_client_config(&params, local_bind, &android_hints()))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_aster_mobile_AsterEasyTier_renderConfig(
    mut env: JNIEnv,
    _class: JClass,
    link: JString,
    bind: JString,
) -> jstring {
    let result = (|| {
        let link = java_string(&mut env, &link)?;
        let bind = java_string(&mut env, &bind)?;
        render_from_link(&link, &bind)
    })();
    match result {
        Ok(toml) => env
            .new_string(toml)
            .map(|s| s.into_raw())
            .unwrap_or(std::ptr::null_mut()),
        Err(message) => {
            throw(&mut env, &message);
            std::ptr::null_mut()
        }
    }
}

#[cfg(feature = "runtime")]
mod runtime {
    use super::*;
    use std::sync::Mutex;

    use aster_easytier::NoTunClient;

    static CLIENT: Mutex<Option<NoTunClient>> = Mutex::new(None);

    fn lock_client() -> Result<std::sync::MutexGuard<'static, Option<NoTunClient>>, String> {
        Ok(CLIENT.lock().unwrap_or_else(|err| err.into_inner()))
    }

    pub fn start_from_pair_link(link: &str) -> Result<u16, String> {
        let params = parse_pair_link(link).map_err(|err| err.to_string())?;
        let mut guard = lock_client()?;
        // Drop any previous node first so the preferred loopback port can be reused.
        *guard = None;
        let local_addr =
            pick_loopback_port(DEFAULT_LOCAL_PORT).map_err(|err| format!("无法分配本地端口：{err}"))?;
        let client = NoTunClient::start_with_hints(&params, local_addr, &android_hints())
            .map_err(|err| err.to_string())?;
        if !client.is_running() {
            return Err(client
                .latest_error()
                .unwrap_or_else(|| "EasyTier 未能保持运行".to_string()));
        }
        let port = local_addr.port();
        *guard = Some(client);
        Ok(port)
    }

    pub fn stop() {
        if let Ok(mut guard) = lock_client() {
            *guard = None;
        }
    }

    pub fn is_running() -> bool {
        lock_client()
            .ok()
            .and_then(|guard| guard.as_ref().map(NoTunClient::is_running))
            .unwrap_or(false)
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_aster_mobile_AsterEasyTier_startFromPairLink(
    mut env: JNIEnv,
    _class: JClass,
    link: JString,
) -> jint {
    #[cfg(not(feature = "runtime"))]
    {
        let _ = link;
        throw(
            &mut env,
            "aster-easytier-jni was built without the runtime feature",
        );
        return 0;
    }
    #[cfg(feature = "runtime")]
    {
        let result = java_string(&mut env, &link).and_then(|link| runtime::start_from_pair_link(&link));
        match result {
            Ok(port) => port as jint,
            Err(message) => {
                throw(&mut env, &message);
                0
            }
        }
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_aster_mobile_AsterEasyTier_stop(mut env: JNIEnv, _class: JClass) {
    #[cfg(not(feature = "runtime"))]
    {
        throw(
            &mut env,
            "aster-easytier-jni was built without the runtime feature",
        );
        return;
    }
    #[cfg(feature = "runtime")]
    {
        let _ = env;
        runtime::stop();
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_aster_mobile_AsterEasyTier_isRunning(
    mut env: JNIEnv,
    _class: JClass,
) -> jboolean {
    #[cfg(not(feature = "runtime"))]
    {
        throw(
            &mut env,
            "aster-easytier-jni was built without the runtime feature",
        );
        return 0;
    }
    #[cfg(feature = "runtime")]
    {
        let _ = env;
        if runtime::is_running() { 1 } else { 0 }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn render_from_link_nests_identity_and_sets_no_tun() {
        let toml = render_from_link(
            "aster://pair?net=aster-abc&secret=s3cret&peer=tcp://203.0.113.9:11010&target=10.144.144.1:8787",
            "127.0.0.1:18787",
        )
        .unwrap();
        assert!(toml.contains("[network_identity]"));
        assert!(toml.contains("network_name = \"aster-abc\""));
        assert!(toml.contains("hostname = \"aster-android\""));
        assert!(toml.contains("instance_name = \"aster-android\""));
        assert!(toml.contains("bind_addr = \"127.0.0.1:18787\""));
        assert!(toml.contains("no_tun = true"));
        assert!(toml.contains("use_smoltcp = true"));
        let before_identity = toml.split("[network_identity]").next().unwrap();
        assert!(!before_identity.contains("network_name"));
    }

    #[test]
    fn render_from_link_rejects_invalid_bind() {
        let err = render_from_link(
            "aster://pair?net=n&secret=s&peer=tcp://1.2.3.4:11010&target=10.144.144.1:8787",
            "not-a-bind",
        )
        .unwrap_err();
        assert!(err.contains("bind"));
        assert!(!err.contains("s"));
    }

    #[test]
    fn render_from_link_errors_do_not_echo_secret() {
        let err = render_from_link("https://example.com", "127.0.0.1:18787").unwrap_err();
        assert!(!err.to_lowercase().contains("secret"));
    }
}
