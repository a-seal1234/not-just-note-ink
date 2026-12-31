use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use super::{Document, LayerId, LayerNode, LayerNodeMeta};
use crate::tiles::TileFormat;

/// The folder that a new cel goes into. If it doesn't exist yet, it gets made with `members` in it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CelFolder {
    pub id: LayerId,
    pub name: String,
    #[serde(default)]
    pub members: Vec<LayerId>,
}

impl Document {
    /// Puts a new cel on top of the layers, or of its folder, in one undo step.
    /// The app does the same in `celFolder.ts`.
    pub fn add_cel(&mut self, mut cel: LayerNodeMeta, folder: Option<&CelFolder>) -> LayerNodeMeta {
        let Some(folder) = folder else {
            return self.add_layer(cel, Some(0), true, true);
        };
        let before_layers = self.layers.iter().map(|l| l.meta.clone()).collect();
        let before_active = self.active_layer_id.clone();
        if self.layer_index(&folder.id).is_none() {
            self.create_cel_folder(folder);
        }
        let index = self.layer_index(&folder.id).map_or(0, |i| i + 1);
        cel.parent_id = Some(folder.id.clone());
        let cel = self.add_layer(cel, Some(index), true, false);
        self.record_tree_history(
            "layer",
            format!("Add {}", cel.name),
            Some(cel.id.clone()),
            before_layers,
            before_active,
            Vec::new(),
            Vec::new(),
            Vec::new(),
            None,
        );
        cel
    }

    /// Makes the folder in place of its topmost member.
    fn create_cel_folder(&mut self, folder: &CelFolder) {
        let moving: HashSet<LayerId> =
            folder.members.iter().flat_map(|id| self.collect_subtree_ids(id)).collect();
        let index =
            self.layers.iter().position(|l| moving.contains(&l.meta.id)).unwrap_or_default();
        let (mut moved, mut rest): (Vec<_>, Vec<_>) =
            self.layers.drain(..).partition(|l| moving.contains(&l.meta.id));
        for layer in moved.iter_mut().filter(|l| folder.members.contains(&l.meta.id)) {
            layer.meta.parent_id = Some(folder.id.clone());
        }
        let meta = LayerNodeMeta::new_folder(folder.id.clone(), folder.name.clone());
        let node = LayerNode::new(meta, TileFormat::Color32Bit);
        rest.splice(index..index, std::iter::once(node).chain(moved));
        self.layers = rest;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::{CanvasColorMode, CanvasDimensions};

    fn document(layers: &[(&str, Option<&str>)]) -> Document {
        let size = CanvasDimensions { width: 64, height: 64, dpi: 72 };
        let mut doc =
            Document::new_blank("doc", "Doc", size, CanvasColorMode::Color, "#ffffff", 60.0, 10);
        doc.layers.clear();
        for (id, parent) in layers {
            let mut meta = LayerNodeMeta::new_raster(*id, *id);
            meta.parent_id = parent.map(str::to_string);
            doc.layers.push(LayerNode::new(meta, TileFormat::Color32Bit));
        }
        doc
    }

    fn tree(doc: &Document) -> Vec<(&str, Option<&str>)> {
        doc.layers.iter().map(|l| (l.meta.id.as_str(), l.meta.parent_id.as_deref())).collect()
    }

    #[test]
    fn makes_the_folder_with_the_first_cel_in_one_undo_step() {
        let before = [("ink", None), ("two", None), ("one", None), ("paper", None)];
        let mut doc = document(&before);
        let folder = CelFolder {
            id: "cels".into(),
            name: "Cels".into(),
            members: vec!["one".into(), "two".into()],
        };

        let cel = doc.add_cel(LayerNodeMeta::new_raster("three", "Three"), Some(&folder));
        assert_eq!(cel.parent_id.as_deref(), Some("cels"));
        let with_folder = [
            ("ink", None),
            ("cels", None),
            ("three", Some("cels")),
            ("two", Some("cels")),
            ("one", Some("cels")),
            ("paper", None),
        ];
        assert_eq!(tree(&doc), with_folder);
        assert_eq!(doc.active_layer_id.as_deref(), Some("three"));

        doc.undo();
        assert_eq!(tree(&doc), before);
        doc.redo();
        assert_eq!(tree(&doc), with_folder);

        doc.add_cel(LayerNodeMeta::new_raster("four", "Four"), Some(&folder));
        assert_eq!(tree(&doc)[1..4], [("cels", None), ("four", Some("cels")), ("three", Some("cels"))]);
    }

    #[test]
    fn puts_cels_on_top_without_a_folder() {
        let mut doc = document(&[("ink", None)]);
        doc.add_cel(LayerNodeMeta::new_raster("one", "One"), None);
        assert_eq!(tree(&doc), [("one", None), ("ink", None)]);
    }
}
