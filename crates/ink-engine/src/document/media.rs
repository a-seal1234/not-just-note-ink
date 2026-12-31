//! D3.2: Playable Media Node data model & `poster_asset_hash` static fallback schema.
//!
//! Data model + CommandLog + ContentStore GC + Offline Reconstructor + static fallback hook only.
//! No interactive player UI yet.

use serde::{Deserialize, Serialize};

/// Unique identifier for a media node within a layer.
pub type MediaNodeId = String;

/// Placement bounds for a media node in document coordinates.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub rotation_deg: f32,
}

/// Playback loop mode for animated media.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaLoopMode {
    #[default]
    Loop,
    Once,
    PingPong,
}

/// Discriminated payload for a playable media node.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MediaPayload {
    /// Embedded HTML widget (single-file, sandboxed iframe).
    Html {
        entry_asset_hash: String,
        #[serde(default)]
        sandbox_flags: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        initial_state: Option<serde_json::Value>,
    },
    /// Animated GIF with loop control.
    Gif {
        asset_hash: String,
        #[serde(default)]
        loop_mode: MediaLoopMode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fps_override: Option<f32>,
    },
    /// Vector animation driven by a deterministic DSL.
    VectorAnim {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        dsl_asset_hash: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        inline_dsl: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_layer_id: Option<String>,
        #[serde(default)]
        duration_ms: u64,
        #[serde(default = "default_anim_fps")]
        fps: f32,
    },
    /// 3D scene (camera + lighting state).
    Scene3d {
        scene_asset_hash: String,
        #[serde(default)]
        camera_state: serde_json::Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        lighting_state: Option<serde_json::Value>,
    },
}

fn default_anim_fps() -> f32 {
    30.0
}

/// A playable media node attached to a layer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayableMediaNode {
    pub id: MediaNodeId,
    pub layer_id: String,
    pub bounds: MediaBounds,
    /// Content hash of the static poster image (PNG) for offline/export fallback.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub poster_asset_hash: Option<String>,
    pub payload: MediaPayload,
    #[serde(default = "default_true")]
    pub visible: bool,
    #[serde(default)]
    pub locked: bool,
    #[serde(default = "default_opacity")]
    pub opacity: f32,
    pub rev: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra: Option<serde_json::Value>,
}

fn default_true() -> bool {
    true
}

fn default_opacity() -> f32 {
    1.0
}

impl PlayableMediaNode {
    /// Returns all asset hashes referenced by this node (poster + payload).
    pub fn referenced_asset_hashes(&self) -> Vec<String> {
        let mut hashes = Vec::new();
        if let Some(ref h) = self.poster_asset_hash {
            hashes.push(h.clone());
        }
        match &self.payload {
            MediaPayload::Html { entry_asset_hash, .. } => {
                hashes.push(entry_asset_hash.clone());
            }
            MediaPayload::Gif { asset_hash, .. } => {
                hashes.push(asset_hash.clone());
            }
            MediaPayload::VectorAnim {
                dsl_asset_hash,
                ..
            } => {
                if let Some(ref h) = dsl_asset_hash {
                    hashes.push(h.clone());
                }
            }
            MediaPayload::Scene3d { scene_asset_hash, .. } => {
                hashes.push(scene_asset_hash.clone());
            }
        }
        hashes
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_node_all_four_payload_kinds_serialize_roundtrip() {
        let html_node = PlayableMediaNode {
            id: "n1".into(),
            layer_id: "l1".into(),
            bounds: MediaBounds { x: 0.0, y: 0.0, width: 100.0, height: 200.0, rotation_deg: 0.0 },
            poster_asset_hash: Some("abc".into()),
            payload: MediaPayload::Html {
                entry_asset_hash: "def".into(),
                sandbox_flags: vec!["allow-scripts".into()],
                initial_state: None,
            },
            visible: true,
            locked: false,
            opacity: 1.0,
            rev: 0,
            extra: None,
        };
        let json = serde_json::to_string(&html_node).unwrap();
        let restored: PlayableMediaNode = serde_json::from_str(&json).unwrap();
        assert_eq!(html_node, restored);

        let gif_node = PlayableMediaNode {
            payload: MediaPayload::Gif {
                asset_hash: "gif1".into(),
                loop_mode: MediaLoopMode::PingPong,
                fps_override: Some(24.0),
            },
            ..html_node.clone()
        };
        let json = serde_json::to_string(&gif_node).unwrap();
        let restored: PlayableMediaNode = serde_json::from_str(&json).unwrap();
        assert_eq!(gif_node, restored);

        let vec_anim_node = PlayableMediaNode {
            payload: MediaPayload::VectorAnim {
                dsl_asset_hash: Some("dsl1".into()),
                inline_dsl: None,
                target_layer_id: Some("l2".into()),
                duration_ms: 5000,
                fps: 30.0,
            },
            ..html_node.clone()
        };
        let json = serde_json::to_string(&vec_anim_node).unwrap();
        let restored: PlayableMediaNode = serde_json::from_str(&json).unwrap();
        assert_eq!(vec_anim_node, restored);

        let scene3d_node = PlayableMediaNode {
            payload: MediaPayload::Scene3d {
                scene_asset_hash: "scene1".into(),
                camera_state: serde_json::json!({}),
                lighting_state: None,
            },
            ..html_node.clone()
        };
        let json = serde_json::to_string(&scene3d_node).unwrap();
        let restored: PlayableMediaNode = serde_json::from_str(&json).unwrap();
        assert_eq!(scene3d_node, restored);
    }

    #[test]
    fn referenced_asset_hashes_collects_all_payload_refs() {
        let node = PlayableMediaNode {
            id: "n1".into(),
            layer_id: "l1".into(),
            bounds: MediaBounds { x: 0.0, y: 0.0, width: 100.0, height: 200.0, rotation_deg: 0.0 },
            poster_asset_hash: Some("poster".into()),
            payload: MediaPayload::Html {
                entry_asset_hash: "html1".into(),
                sandbox_flags: vec![],
                initial_state: None,
            },
            visible: true,
            locked: false,
            opacity: 1.0,
            rev: 0,
            extra: None,
        };
        let hashes = node.referenced_asset_hashes();
        assert!(hashes.contains(&"poster".to_string()));
        assert!(hashes.contains(&"html1".to_string()));
        assert_eq!(hashes.len(), 2);
    }
}
