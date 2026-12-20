//! Document tree, layer metadata, and multi-tab `DocumentManager` — the single source of
//! truth for all documents, layers, masks, raster tiles, and CoW history in Rust.

pub mod doc;
pub mod manager;
pub mod types;

pub use doc::{
    Document, LayerNode, LayerQuadBuffer, LayerQuadSlot, LayerQuads, NeighborPageSlot,
    NeighborSlotTexture,
};
pub use manager::{DocumentManager, MemoryPurgeOutcome};
pub use types::{
    BlendMode, CanvasColorMode, CanvasDimensions, CanvasTextureConfig, ComicFrame, DocumentId,
    DocumentMetaSnapshot, ExpressionColor, ImpastoLayerLight, LayerColorLabel, LayerId,
    LayerNodeMeta, LayerPropsPatch, LayerType, PdfLinkedMeta, Point2D, ToneDensityType,
    ToneDotShape,
};
