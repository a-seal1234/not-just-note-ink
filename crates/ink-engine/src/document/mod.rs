//! Document tree, layer metadata, and multi-tab `DocumentManager` — the single source of
//! truth for all documents, layers, masks, raster tiles, and CoW history in Rust.

pub mod cel_folder;
pub mod doc;
pub mod manager;
pub mod media;
pub mod merge_layers;
pub mod types;

pub use cel_folder::CelFolder;
pub use doc::{
    Document, LayerNode, LayerQuadBuffer, LayerQuadSlot, LayerQuads, NeighborPageSlot,
    NeighborSlotTexture,
};
pub use manager::{DocumentManager, MemoryPurgeOutcome};
pub use media::{
    MediaBounds, MediaLoopMode, MediaNodeId, MediaPayload, PlayableMediaNode,
};
pub use types::{
    BlendMode, CanvasColorMode, CanvasDimensions, CanvasTextureConfig, ComicFrame, DocumentId,
    DocumentMetaSnapshot, ExpressionColor, ImpastoLayerLight, LayerColorLabel, LayerId,
    LayerNodeMeta, LayerPropsPatch, LayerType, PdfLinkedMeta, Point2D, ToneDensityType,
    ToneDotShape,
};
