pub mod interaction;
pub mod layout;
pub mod model;
pub mod render;

use crate::interaction::InteractionState;
use crate::layout::{layout_document, LaidOutDocument};
use crate::model::MarkdownSnapshot;
use gpui::{AnyElement, App, Window};
use react_native_gpui::extensions::input::{InputContext, InputSpec, MouseEvent, Propagation};
use react_native_gpui::extensions::{
    register_component_renderer, ComponentNode, ComponentRenderer,
};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
#[cfg(not(test))]
use std::ffi::{c_char, CStr};
use std::hash::{BuildHasher, Hash, Hasher};
use std::sync::{Arc, Mutex, OnceLock};

#[cfg(not(test))]
type MeasureFn = extern "C" fn(*const c_char, f32, f32, f32, f32, *mut f32, *mut f32);

#[cfg(not(test))]
extern "C" {
    fn rn_gpui_markdown_set_measure_fn(cb: MeasureFn);
}

const FNV_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0100_0000_01b3;
const VALUE_HASH_DOMAIN: u64 = 0x5641_4c55_455f_4d44;

struct FnvHasher {
    state: u64,
}

impl FnvHasher {
    #[inline]
    fn new() -> Self {
        Self {
            state: FNV_OFFSET_BASIS,
        }
    }
}

impl Hasher for FnvHasher {
    #[inline]
    fn finish(&self) -> u64 {
        self.state
    }

    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        let mut h = self.state;
        for &b in bytes {
            h ^= b as u64;
            h = h.wrapping_mul(FNV_PRIME);
        }
        self.state = h;
    }

    #[inline]
    fn write_u8(&mut self, i: u8) {
        self.state ^= i as u64;
        self.state = self.state.wrapping_mul(FNV_PRIME);
    }

    #[inline]
    fn write_u32(&mut self, i: u32) {
        self.state ^= i as u64;
        self.state = self.state.wrapping_mul(FNV_PRIME);
    }

    #[inline]
    fn write_i32(&mut self, i: i32) {
        self.write_u32(i as u32);
    }

    #[inline]
    fn write_u64(&mut self, i: u64) {
        self.state ^= i;
        self.state = self.state.wrapping_mul(FNV_PRIME);
    }

    #[inline]
    fn write_usize(&mut self, i: usize) {
        self.write_u64(i as u64);
    }
}

#[derive(Clone, Copy, Default)]
struct FnvBuildHasher;

impl BuildHasher for FnvBuildHasher {
    type Hasher = FnvHasher;

    #[inline]
    fn build_hasher(&self) -> Self::Hasher {
        FnvHasher::new()
    }
}

struct LruNode<K, V> {
    key: K,
    value: V,
    prev: Option<usize>,
    next: Option<usize>,
}

struct CacheMap<K, V> {
    max_entries: usize,
    entries: HashMap<K, usize, FnvBuildHasher>,
    nodes: Vec<Option<LruNode<K, V>>>,
    head: Option<usize>,
    tail: Option<usize>,
}

impl<K: Clone + Eq + Hash, V: Clone> CacheMap<K, V> {
    fn new(max_entries: usize) -> Self {
        Self {
            max_entries,
            entries: HashMap::with_capacity_and_hasher(max_entries, FnvBuildHasher),
            nodes: Vec::with_capacity(max_entries),
            head: None,
            tail: None,
        }
    }

    fn move_to_tail(&mut self, idx: usize) {
        if self.tail == Some(idx) {
            return;
        }
        let (prev, next) = match self.nodes[idx].as_ref() {
            Some(node) => (node.prev, node.next),
            None => return,
        };
        if let Some(p) = prev {
            if let Some(pn) = self.nodes[p].as_mut() {
                pn.next = next;
            }
        } else {
            self.head = next;
        }
        if let Some(n) = next {
            if let Some(nn) = self.nodes[n].as_mut() {
                nn.prev = prev;
            }
        }
        let old_tail = self.tail;
        if let Some(node) = self.nodes[idx].as_mut() {
            node.prev = old_tail;
            node.next = None;
        }
        if let Some(t) = old_tail {
            if let Some(tn) = self.nodes[t].as_mut() {
                tn.next = Some(idx);
            }
        } else {
            self.head = Some(idx);
        }
        self.tail = Some(idx);
    }

    fn get(&mut self, key: &K) -> Option<V> {
        let idx = *self.entries.get(key)?;
        self.move_to_tail(idx);
        self.nodes[idx].as_ref().map(|n| n.value.clone())
    }

    fn insert(&mut self, key: K, value: V) {
        if self.max_entries == 0 {
            return;
        }
        if let Some(&idx) = self.entries.get(&key) {
            if let Some(node) = self.nodes[idx].as_mut() {
                node.value = value;
            }
            self.move_to_tail(idx);
            return;
        }
        if self.entries.len() >= self.max_entries {
            if let Some(lru_idx) = self.head {
                let evicted_key = if let Some(evicted) = self.nodes[lru_idx].take() {
                    let next = evicted.next;
                    self.head = next;
                    if let Some(n) = next {
                        if let Some(nn) = self.nodes[n].as_mut() {
                            nn.prev = None;
                        }
                    } else {
                        self.tail = None;
                    }
                    Some(evicted.key)
                } else {
                    None
                };
                if let Some(k) = evicted_key {
                    self.entries.remove(&k);
                }
                let old_tail = self.tail;
                self.entries.insert(key.clone(), lru_idx);
                self.nodes[lru_idx] = Some(LruNode {
                    key,
                    value,
                    prev: old_tail,
                    next: None,
                });
                if let Some(t) = old_tail {
                    if let Some(tn) = self.nodes[t].as_mut() {
                        tn.next = Some(lru_idx);
                    }
                } else {
                    self.head = Some(lru_idx);
                }
                self.tail = Some(lru_idx);
                return;
            }
        }
        let idx = self.nodes.len();
        let old_tail = self.tail;
        self.entries.insert(key.clone(), idx);
        self.nodes.push(Some(LruNode {
            key,
            value,
            prev: old_tail,
            next: None,
        }));
        if let Some(t) = old_tail {
            if let Some(tn) = self.nodes[t].as_mut() {
                tn.next = Some(idx);
            }
        } else {
            self.head = Some(idx);
        }
        self.tail = Some(idx);
    }
}

fn hash_bytes(bytes: &[u8]) -> u64 {
    let mut hasher = FnvHasher::new();
    hasher.write(bytes);
    hasher.finish()
}

fn hash_json_value_inner(value: &Value, hasher: &mut FnvHasher, nodes: &mut usize) {
    *nodes += 1;
    match value {
        Value::Null => {
            hasher.write_u8(0);
        }
        Value::Bool(b) => {
            hasher.write_u8(1);
            hasher.write_u8(*b as u8);
        }
        Value::Number(n) => {
            hasher.write_u8(2);
            if let Some(u) = n.as_u64() {
                hasher.write_u8(0);
                hasher.write_u64(u);
            } else if let Some(i) = n.as_i64() {
                hasher.write_u8(1);
                hasher.write_u64(i as u64);
            } else if let Some(f) = n.as_f64() {
                hasher.write_u8(2);
                hasher.write_u64(f.to_bits());
            }
        }
        Value::String(s) => {
            hasher.write_u8(3);
            hasher.write_usize(s.len());
            hasher.write(s.as_bytes());
        }
        Value::Array(arr) => {
            hasher.write_u8(4);
            hasher.write_usize(arr.len());
            for elem in arr {
                hash_json_value_inner(elem, hasher, nodes);
            }
        }
        Value::Object(map) => {
            hasher.write_u8(5);
            hasher.write_usize(map.len());
            let mut acc = 0u64;
            for (k, v) in map {
                let mut entry_hasher = FnvHasher::new();
                entry_hasher.write_usize(k.len());
                entry_hasher.write(k.as_bytes());
                hash_json_value_inner(v, &mut entry_hasher, nodes);
                acc = acc.wrapping_add(entry_hasher.finish());
            }
            hasher.write_u64(acc);
        }
    }
}

fn hash_json_value(value: &Value) -> (u64, usize) {
    let mut hasher = FnvHasher::new();
    let mut nodes = 0usize;
    hash_json_value_inner(value, &mut hasher, &mut nodes);
    (hasher.finish(), nodes)
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum SnapshotCacheKey {
    Json { hash: u64, len: usize },
    Value { hash: u64, nodes: usize },
}

fn snapshot_cache() -> &'static Mutex<CacheMap<SnapshotCacheKey, Arc<MarkdownSnapshot>>> {
    static SNAPSHOT_CACHE: OnceLock<Mutex<CacheMap<SnapshotCacheKey, Arc<MarkdownSnapshot>>>> =
        OnceLock::new();
    SNAPSHOT_CACHE.get_or_init(|| Mutex::new(CacheMap::new(128)))
}

fn snapshot_from_str(json: &str) -> Option<Arc<MarkdownSnapshot>> {
    let cache = snapshot_cache();
    let hash = hash_bytes(json.as_bytes());
    let key = SnapshotCacheKey::Json {
        hash,
        len: json.len(),
    };
    if let Some(hit) = cache.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        return Some(hit);
    }
    let mut parsed: MarkdownSnapshot = match serde_json::from_str(json) {
        Ok(parsed) => parsed,
        Err(error) => {
            log::error!("failed to parse markdown snapshot: {error}");
            return None;
        }
    };
    parsed.content_hash = hash ^ (json.len() as u64);
    let arc = Arc::new(parsed);
    cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, arc.clone());
    Some(arc)
}

fn snapshot_from_value(value: &Value) -> Option<Arc<MarkdownSnapshot>> {
    let cache = snapshot_cache();
    let (hash, nodes) = hash_json_value(value);
    let key = SnapshotCacheKey::Value { hash, nodes };
    if let Some(hit) = cache.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        return Some(hit);
    }
    let mut parsed = match MarkdownSnapshot::deserialize(value) {
        Ok(parsed) => parsed,
        Err(error) => {
            log::error!("failed to deserialize markdown snapshot value: {error}");
            return None;
        }
    };
    parsed.content_hash = hash ^ (nodes as u64) ^ VALUE_HASH_DOMAIN;
    let arc = Arc::new(parsed);
    cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, arc.clone());
    Some(arc)
}

fn layout_cached(snapshot: &MarkdownSnapshot, max_width: Option<f32>) -> Arc<LaidOutDocument> {
    static LAYOUT_CACHE: OnceLock<Mutex<CacheMap<(u64, u64), Arc<LaidOutDocument>>>> =
        OnceLock::new();
    let cache = LAYOUT_CACHE.get_or_init(|| Mutex::new(CacheMap::new(128)));
    let width_key = max_width
        .map(|w| (w * 10.0).round() as u64)
        .unwrap_or(u64::MAX);
    let key = (snapshot.content_hash, width_key);
    if let Some(hit) = cache.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        return hit;
    }
    let laid_out = Arc::new(layout_document(snapshot, max_width));
    cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, laid_out.clone());
    laid_out
}

fn clamp_axis(value: f32, min: f32, max: f32) -> f32 {
    let safe_value = if value.is_finite() {
        value.max(0.0)
    } else {
        0.0
    };
    let min_bound = if min.is_finite() { min.max(0.0) } else { 0.0 };
    let capped = if max.is_finite() {
        safe_value.min(max.max(0.0))
    } else {
        safe_value
    };
    capped.max(min_bound)
}

pub fn measure_snapshot(
    snapshot: &MarkdownSnapshot,
    min_width: f32,
    min_height: f32,
    max_width: f32,
    max_height: f32,
) -> (f32, f32) {
    let width_constraint = if max_width.is_finite() && max_width > 0.0 {
        Some(max_width)
    } else {
        None
    };
    let doc = layout_cached(snapshot, width_constraint);
    (
        clamp_axis(doc.width, min_width, max_width),
        clamp_axis(doc.height, min_height, max_height),
    )
}

#[cfg(not(test))]
extern "C" fn markdown_measure_cb(
    snapshot_json: *const c_char,
    min_width: f32,
    min_height: f32,
    max_width: f32,
    max_height: f32,
    out_width: *mut f32,
    out_height: *mut f32,
) {
    let fallback = (
        clamp_axis(0.0, min_width, max_width),
        clamp_axis(0.0, min_height, max_height),
    );
    let result = std::panic::catch_unwind(|| {
        if snapshot_json.is_null() {
            return fallback;
        }
        let json = unsafe { CStr::from_ptr(snapshot_json) }
            .to_str()
            .unwrap_or("");
        let Some(snapshot) = snapshot_from_str(json) else {
            return fallback;
        };
        measure_snapshot(&snapshot, min_width, min_height, max_width, max_height)
    })
    .unwrap_or(fallback);

    unsafe {
        if !out_width.is_null() {
            *out_width = result.0;
        }
        if !out_height.is_null() {
            *out_height = result.1;
        }
    }
}

struct NodeLayoutEntry {
    props: Arc<Value>,
    width_key: u64,
    doc: Arc<LaidOutDocument>,
}

struct MarkdownRenderer {
    interaction: InteractionState,
    node_cache: Mutex<CacheMap<i32, NodeLayoutEntry>>,
}

impl MarkdownRenderer {
    fn layout_for_node(&self, node: &ComponentNode) -> Option<Arc<LaidOutDocument>> {
        if node.props.is_null() || node.props.as_object().is_some_and(|m| m.is_empty()) {
            return None;
        }
        let width = (node.frame.w > 0.0).then_some(node.frame.w);
        let width_key = width.map(|w| (w * 10.0).round() as u64).unwrap_or(u64::MAX);
        if let Some(entry) = self
            .node_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&node.tag)
        {
            if Arc::ptr_eq(&entry.props, &node.props) && entry.width_key == width_key {
                return Some(entry.doc);
            }
        }
        let snapshot = snapshot_from_value(&node.props)?;
        let doc = layout_cached(&snapshot, width);
        self.node_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                node.tag,
                NodeLayoutEntry {
                    props: node.props.clone(),
                    width_key,
                    doc: doc.clone(),
                },
            );
        Some(doc)
    }
}

impl ComponentRenderer for MarkdownRenderer {
    fn render(
        &self,
        _node: &ComponentNode,
        _window: &mut Window,
        _cx: &mut App,
    ) -> Option<AnyElement> {
        None
    }

    fn content(
        &self,
        node: &ComponentNode,
        _window: &mut Window,
        _cx: &mut App,
    ) -> Option<AnyElement> {
        let doc = self.layout_for_node(node)?;
        Some(render::render_document(&doc, node.tag, &self.interaction))
    }

    fn input(&self, _node: &ComponentNode) -> InputSpec {
        InteractionState::input_spec()
    }

    fn claims_press(&self, _node: &ComponentNode) -> bool {
        true
    }

    fn on_mouse_down(
        &self,
        node: &ComponentNode,
        event: &MouseEvent,
        _cx: &mut InputContext<'_>,
    ) -> Propagation {
        let Some(doc) = self.layout_for_node(node) else {
            return Propagation::Continue;
        };
        self.interaction.on_mouse_down(node.tag, &doc, event)
    }

    fn on_mouse_up(
        &self,
        node: &ComponentNode,
        event: &MouseEvent,
        cx: &mut InputContext<'_>,
    ) -> Propagation {
        let Some(doc) = self.layout_for_node(node) else {
            return Propagation::Continue;
        };
        self.interaction.on_mouse_up(node.tag, &doc, event, cx)
    }
}

impl Clone for NodeLayoutEntry {
    fn clone(&self) -> Self {
        Self {
            props: self.props.clone(),
            width_key: self.width_key,
            doc: self.doc.clone(),
        }
    }
}

pub fn rn_gpui_register() {
    #[cfg(not(test))]
    unsafe {
        rn_gpui_markdown_set_measure_fn(markdown_measure_cb);
    }
    let renderer = Arc::new(MarkdownRenderer {
        interaction: InteractionState::default(),
        node_cache: Mutex::new(CacheMap::new(128)),
    });
    register_component_renderer("EnrichedMarkdown", renderer.clone());
    register_component_renderer("EnrichedMarkdownText", renderer);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{AstNode, BlockStyle, MarkdownStyle};
    use std::collections::HashMap;

    fn sample_paragraph_snapshot(text: &str) -> MarkdownSnapshot {
        let mut text_node = AstNode {
            node_type: "Text".to_string(),
            content: Some(text.to_string()),
            ..Default::default()
        };
        if text.is_empty() {
            text_node.content = None;
        }
        let para = AstNode {
            node_type: "Paragraph".to_string(),
            children: if text.is_empty() {
                None
            } else {
                Some(vec![text_node])
            },
            ..Default::default()
        };
        MarkdownSnapshot {
            content_hash: if text.is_empty() { 1 } else { 2 },
            ast: AstNode {
                node_type: "Document".to_string(),
                children: Some(vec![para]),
                attributes: Some(HashMap::new()),
                ..Default::default()
            },
            style: MarkdownStyle {
                paragraph: BlockStyle {
                    font_size: 15.0,
                    line_height: 21.0,
                    ..Default::default()
                },
                ..Default::default()
            },
            ..Default::default()
        }
    }

    #[test]
    fn measure_snapshot_clamps_to_minimum_and_maximum_constraints() {
        let short = sample_paragraph_snapshot("Short reply");
        let (w, h) = measure_snapshot(&short, 804.0, 0.0, 804.0, f32::INFINITY);
        assert!((w - 804.0).abs() < 0.01, "expected 804.0 width, got {w}");
        assert!(h > 0.0);

        let empty = sample_paragraph_snapshot("");
        let (ew, eh) = measure_snapshot(&empty, 804.0, 22.0, 804.0, f32::INFINITY);
        assert!((ew - 804.0).abs() < 0.01);
        assert!((eh - 22.0).abs() < 0.01);

        let tall = sample_paragraph_snapshot("Word ".repeat(80).trim());
        let (cw, ch) = measure_snapshot(&tall, 0.0, 0.0, 120.0, 40.0);
        assert!(cw <= 120.0);
        assert!(ch <= 40.0);
    }

    #[test]
    fn cache_map_promotes_on_get_and_evicts_lru() {
        let mut cache = CacheMap::new(3);
        cache.insert(1, "one");
        cache.insert(2, "two");
        cache.insert(3, "three");

        // Promote key 1 to MRU; order is now [2, 3, 1].
        assert_eq!(cache.get(&1), Some("one"));

        // Inserting key 4 must evict LRU key 2, not key 1.
        cache.insert(4, "four");
        assert_eq!(cache.get(&2), None);
        assert_eq!(cache.get(&1), Some("one"));
        assert_eq!(cache.get(&3), Some("three"));
        assert_eq!(cache.get(&4), Some("four"));

        // Updating key 1 promotes it; order is now [3, 4, 1].
        cache.insert(1, "ONE");
        cache.insert(5, "five");
        assert_eq!(cache.get(&3), None);
        assert_eq!(cache.get(&1), Some("ONE"));
        assert_eq!(cache.get(&4), Some("four"));
        assert_eq!(cache.get(&5), Some("five"));
    }

    #[test]
    fn hash_json_value_is_deterministic_and_order_independent() {
        let v1 = serde_json::json!({
            "ast": { "type": "Document", "children": [{ "type": "Text", "content": "hi" }] },
            "isGFM": true,
            "numberOfLines": 0
        });
        let mut map2 = serde_json::Map::new();
        map2.insert("numberOfLines".to_string(), serde_json::json!(0));
        map2.insert("isGFM".to_string(), serde_json::json!(true));
        map2.insert(
            "ast".to_string(),
            serde_json::json!({ "children": [{ "content": "hi", "type": "Text" }], "type": "Document" }),
        );
        let v2 = Value::Object(map2);

        assert_eq!(hash_json_value(&v1), hash_json_value(&v2));
        let v3 = serde_json::json!({
            "ast": { "type": "Document", "children": [{ "type": "Text", "content": "bye" }] },
            "isGFM": true,
            "numberOfLines": 0
        });
        assert_ne!(hash_json_value(&v1), hash_json_value(&v3));
    }

    #[test]
    fn snapshot_from_value_caches_and_matches_fields() {
        let v = serde_json::json!({
            "ast": {
                "type": "Document",
                "children": [{
                    "type": "Paragraph",
                    "children": [{ "type": "Text", "content": "Direct value" }]
                }]
            },
            "isGFM": true,
            "style": { "paragraph": { "fontSize": 15, "lineHeight": 21 } }
        });
        let s1 = snapshot_from_value(&v).expect("valid snapshot value");
        let s2 = snapshot_from_value(&v).expect("cached snapshot value");
        assert!(Arc::ptr_eq(&s1, &s2));
        assert!(s1.is_gfm);
        assert_eq!(s1.ast.node_type, "Document");
        assert_ne!(s1.content_hash, 0);
    }
}
