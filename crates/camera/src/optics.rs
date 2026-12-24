//! AXIS Optics Control, addressed by the lens IDs the camera reports.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use reqwest::Method;
use serde_json::{Value, json};

use crate::device::{Call, Device};
use crate::{CameraError, ErrorKind};

/// A lens and its current state. Fixed lenses need not report positions.
#[derive(Clone, Debug, PartialEq)]
pub struct Optics {
    /// Opaque camera-assigned identifier, not a video channel.
    pub id: String,
    /// Operations and features advertised for this lens.
    pub capabilities: Vec<String>,
    /// Upper bound for optical magnification.
    pub max_magnification: Option<f64>,
    /// Current optical magnification.
    pub magnification: Option<f64>,
    /// Current focus position from zero to one.
    pub focus_position: Option<f64>,
    /// Whether the camera is changing magnification.
    pub zoom_moving: bool,
    /// Whether the camera is changing focus.
    pub focus_moving: bool,
}

/// One explicit lens command, never a persistent target.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Action {
    /// Set optical magnification from one to the lens maximum.
    Zoom(f64),
    /// Set an absolute focus position from zero to one.
    Focus(f64),
    /// Run autofocus once.
    Autofocus,
    /// Reset focus without resetting zoom.
    ResetFocus,
}

impl Device {
    /// Read every lens in discovery order. Missing Optics Control is [`ErrorKind::Unsupported`].
    pub async fn optics(&self) -> Result<Vec<Optics>, CameraError> {
        let mut lenses = self.lenses().await?;
        if lenses.is_empty() {
            return Ok(lenses);
        }
        let data = self.optics_call("getOptics", None).await?;
        let mut states = BTreeMap::new();
        for row in rows(&data)? {
            if states.insert(id(row)?, row).is_some() {
                return Err(malformed());
            }
        }
        for lens in &mut lenses {
            let row = states.remove(lens.id.as_str()).ok_or_else(malformed)?;
            lens.magnification = number(&row["magnification"])?;
            lens.focus_position = number(&row["focusPosition"])?;
            lens.zoom_moving = moving(row.get("zoomMoving"))?;
            lens.focus_moving = moving(row.get("focusMoving"))?;
        }
        if !states.is_empty() {
            return Err(malformed());
        }
        Ok(lenses)
    }

    /// Validate against the camera's current capabilities and issue just this command.
    /// A timeout does not mean the lens did not move; do not retry automatically.
    pub async fn adjust_optics(&self, id: &str, action: Action) -> Result<(), CameraError> {
        let lens = self
            .lenses()
            .await?
            .into_iter()
            .find(|lens| lens.id == id)
            .ok_or_else(|| CameraError::new(ErrorKind::Unsupported, "unknown optics ID"))?;
        let required = match action {
            Action::Zoom(_) => "zoom",
            Action::Focus(_) | Action::Autofocus | Action::ResetFocus => "focus",
        };
        if !lens.capabilities.iter().any(|cap| cap == required) {
            return Err(CameraError::new(
                ErrorKind::Unsupported,
                format!("lens does not offer {required}"),
            ));
        }
        let mut params = json!({"opticsId": id});
        let method = match action {
            Action::Zoom(value) => {
                if !lens
                    .max_magnification
                    .is_some_and(|max| (1.0..=max).contains(&value))
                {
                    return Err(CameraError::new(
                        ErrorKind::Unsupported,
                        "magnification outside lens limits",
                    ));
                }
                params["magnification"] = json!(value);
                "setMagnification"
            }
            Action::Focus(value) => {
                if !(0.0..=1.0).contains(&value) {
                    return Err(CameraError::new(
                        ErrorKind::Unsupported,
                        "focus must be between zero and one",
                    ));
                }
                params["position"] = json!(value);
                "setFocus"
            }
            Action::Autofocus => {
                // Autofocus blocks until the lens settles, often beyond the normal timeout.
                let mut camera = self.camera.clone();
                camera.timeout = camera.timeout.max(Duration::from_secs(30));
                Self::new(&camera)?
                    .optics_call("performAutofocus", Some(params))
                    .await?;
                return Ok(());
            }
            Action::ResetFocus => {
                params["focus"] = json!(true);
                "reset"
            }
        };
        self.optics_call(method, Some(params)).await?;
        Ok(())
    }

    async fn lenses(&self) -> Result<Vec<Optics>, CameraError> {
        let data = self.optics_call("getCapabilities", None).await?;
        let mut ids = BTreeSet::new();
        let mut lenses = Vec::new();
        for row in rows(&data)? {
            let id = id(row)?;
            if !ids.insert(id) {
                return Err(malformed());
            }
            lenses.push(Optics {
                id: id.to_owned(),
                capabilities: serde_json::from_value(row["capabilities"].clone())
                    .map_err(|_| malformed())?,
                max_magnification: number(&row["maxMagnification"])?,
                magnification: None,
                focus_position: None,
                zoom_moving: false,
                focus_moving: false,
            });
        }
        Ok(lenses)
    }

    async fn optics_call(&self, method: &str, lens: Option<Value>) -> Result<Value, CameraError> {
        let mut request = json!({"apiVersion": "1.0", "method": method});
        if let Some(lens) = lens {
            request["params"] = json!({"optics": [lens]});
        }
        let bytes = self
            .call(&Call {
                method: Method::POST,
                path: "/axis-cgi/opticscontrol.cgi",
                query: &[],
                json: Some(&request),
                signed: true,
            })
            .await
            .map_err(|error| match error.kind {
                ErrorKind::NotFound => CameraError::new(ErrorKind::Unsupported, "Optics Control"),
                _ => error,
            })?;
        let mut reply: Value = serde_json::from_slice(&bytes).map_err(|_| malformed())?;
        if let Some(error) = reply.get("error") {
            let code = error["code"].as_i64().ok_or_else(malformed)?;
            let kind = match code {
                2105 => ErrorKind::Forbidden,
                2106 => ErrorKind::LoginRejected,
                1100 | 2100 | 2102 => ErrorKind::Unsupported,
                _ => ErrorKind::DeviceFault,
            };
            return Err(CameraError::new(
                kind,
                format!("Optics Control {method}: {code}"),
            ));
        }
        if !reply["data"].is_object() {
            return Err(malformed());
        }
        Ok(reply["data"].take())
    }
}

fn malformed() -> CameraError {
    CameraError::new(ErrorKind::Malformed, "invalid Optics Control response")
}

fn rows(data: &Value) -> Result<&Vec<Value>, CameraError> {
    data["optics"].as_array().ok_or_else(malformed)
}

fn id(row: &Value) -> Result<&str, CameraError> {
    row["opticsId"]
        .as_str()
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(malformed)
}

fn number(value: &Value) -> Result<Option<f64>, CameraError> {
    serde_json::from_value(value.clone()).map_err(|_| malformed())
}

fn moving(value: Option<&Value>) -> Result<bool, CameraError> {
    value.map_or(Ok(false), |value| value.as_bool().ok_or_else(malformed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Camera, Host, Scheme};
    use axum::{Json, Router, http::StatusCode, routing::post};
    use tokio::net::TcpListener;

    async fn device(
        answer: impl Fn(Value) -> (StatusCode, Value) + Clone + Send + Sync + 'static,
    ) -> Device {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut camera = Camera::new(Host::parse("127.0.0.1").unwrap());
        camera.web.scheme = Scheme::Http;
        camera.web.port = listener.local_addr().unwrap().port();
        let app = Router::new().fallback(post(
            move |uri: axum::http::Uri, Json(request): Json<Value>| {
                assert_eq!(uri.path(), "/axis-cgi/opticscontrol.cgi");
                let (status, body) = answer(request);
                async move { (status, Json(body)) }
            },
        ));
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Device::new(&camera).unwrap()
    }

    fn capabilities() -> Value {
        json!({"data":{"optics":[
            {"opticsId":"left","capabilities":["focus"]},
            {"opticsId":"right","capabilities":["zoom"],"maxMagnification":2.4}
        ]}})
    }

    #[tokio::test]
    async fn matches_state_by_lens_not_reply_order() {
        let camera = device(|request| {
            assert_eq!(request["apiVersion"], "1.0");
            let reply = match request["method"].as_str().unwrap() {
                "getCapabilities" => capabilities(),
                "getOptics" => json!({"data":{"optics":[
                    {"opticsId":"right","magnification":1.5,"zoomMoving":true},
                    {"opticsId":"left","focusPosition":0.63,"focusMoving":true}
                ]}}),
                _ => panic!("unexpected command"),
            };
            (StatusCode::OK, reply)
        })
        .await;
        let lenses = camera.optics().await.unwrap();
        assert_eq!(lenses[0].id, "left");
        assert_eq!(lenses[0].focus_position, Some(0.63));
        assert!(lenses[0].focus_moving && !lenses[0].zoom_moving);
        assert_eq!(lenses[1].max_magnification, Some(2.4));
        assert_eq!(lenses[1].magnification, Some(1.5));
        assert!(lenses[1].zoom_moving && !lenses[1].focus_moving);
    }

    #[tokio::test]
    async fn distinguishes_missing_control_from_denied_access() {
        for (status, kind) in [
            (StatusCode::NOT_FOUND, ErrorKind::Unsupported),
            (StatusCode::OK, ErrorKind::Unsupported),
            (StatusCode::UNAUTHORIZED, ErrorKind::LoginRequired),
            (StatusCode::FORBIDDEN, ErrorKind::Forbidden),
        ] {
            let camera = device(move |_| (status, json!({"error":{"code":1100}}))).await;
            assert_eq!(camera.optics().await.unwrap_err().kind, kind);
        }
    }

    #[tokio::test]
    async fn only_explicit_valid_actions_reach_the_selected_lens_once() {
        let (sent, mut commands) = tokio::sync::mpsc::unbounded_channel();
        let camera = device(move |request| {
            if request["method"] == "getCapabilities" {
                return (StatusCode::OK, capabilities());
            }
            let reply = if request["method"] == "performAutofocus" {
                json!({"error":{"code":1300}})
            } else {
                json!({"data":{}})
            };
            sent.send(request).unwrap();
            (StatusCode::OK, reply)
        })
        .await;
        for (id, action) in [
            ("unknown", Action::Autofocus),
            ("right", Action::ResetFocus),
            ("right", Action::Focus(0.5)),
            ("left", Action::Zoom(1.0)),
            ("right", Action::Zoom(2.5)),
            ("right", Action::Zoom(0.9)),
            ("left", Action::Focus(f64::NAN)),
            ("left", Action::Focus(1.1)),
        ] {
            assert_eq!(
                camera.adjust_optics(id, action).await.unwrap_err().kind,
                ErrorKind::Unsupported
            );
        }
        assert!(commands.is_empty());
        camera
            .adjust_optics("right", Action::Zoom(2.4))
            .await
            .unwrap();
        camera
            .adjust_optics("left", Action::Focus(0.63))
            .await
            .unwrap();
        camera
            .adjust_optics("left", Action::ResetFocus)
            .await
            .unwrap();
        assert_eq!(
            camera
                .adjust_optics("left", Action::Autofocus)
                .await
                .unwrap_err()
                .kind,
            ErrorKind::DeviceFault
        );
        for (method, lens) in [
            (
                "setMagnification",
                json!({"opticsId":"right","magnification":2.4}),
            ),
            ("setFocus", json!({"opticsId":"left","position":0.63})),
            ("reset", json!({"opticsId":"left","focus":true})),
            ("performAutofocus", json!({"opticsId":"left"})),
        ] {
            assert_eq!(
                commands.try_recv().unwrap(),
                json!({
                    "apiVersion":"1.0", "method":method, "params":{"optics":[lens]}
                })
            );
        }
        assert!(commands.is_empty());
    }
}
