//! Dynamic, window-proportional context budgeting, tool-output pruning planner,
//! and UTF-8-safe progressive transcript clipper.
//!
//! Design principles:
//! - Never hardcodes fixed model input-token limits; every budget scales
//!   proportionally from the active model's discovered/configured window.
//! - Anchors prompt size to provider-measured token usage (`measured + delta`)
//!   when available so 200k–1M+ sessions do not drift on `chars / 4`.
//! - Protects state-mutating and verification tool outputs longer than
//!   ephemeral read/search/log outputs, and skips tiny prunes below
//!   `min_reclaim_share` to preserve prompt-cache prefixes.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub const DEFAULT_RESERVE_SHARE: f64 = 0.15;
pub const DEFAULT_PRUNE_PROTECT_SHARE: f64 = 0.20;
pub const DEFAULT_PRUNE_MIN_RECLAIM_SHARE: f64 = 0.05;
pub const DEFAULT_KEEP_RECENT_SHARE: f64 = 0.20;
pub const DEFAULT_PRECOMPUTE_TRIGGER_RATIO: f64 = 0.85;
#[allow(dead_code)]
pub const DEFAULT_CLIP_CHARS: usize = 2_000;
#[allow(dead_code)]
pub const OVERFLOW_SHRINK_RATIOS: [f64; 4] = [0.85, 0.70, 0.50, 0.35];

const DEFAULT_PROTECTED_TOOLS: [&str; 8] = [
    "write_file",
    "edit",
    "apply_patch",
    "verify",
    "skill",
    "todo_write",
    "update_plan",
    "browser_check_def",
];

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelLimits {
    /// Total model context window reported by provider/catalog/config.
    pub context_window: usize,
    /// Optional separate input-token limit reported by provider (takes min with context_window).
    #[serde(default)]
    pub input_limit: Option<usize>,
    /// Optional user-configured working cap (e.g. cost cap on a 1M model).
    #[serde(default)]
    pub working_cap: Option<usize>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ContextBudgetOptions {
    /// Reserve share of window kept free for output/compaction (default 0.15).
    #[serde(default)]
    pub reserve_share: Option<f64>,
    /// Optional explicit buffer in tokens (overrides reserve_share if < window).
    #[serde(default)]
    pub buffer_tokens: Option<usize>,
    /// Optional explicit buffer percentage (0.0..=100.0, e.g. 20.0 for "20%").
    #[serde(default)]
    pub buffer_percent: Option<f64>,
    /// Share of working window protected for recent tool outputs (default 0.20).
    #[serde(default)]
    pub prune_protect_share: Option<f64>,
    /// Minimum reclaimable share of working window required to trigger pruning (default 0.05).
    #[serde(default)]
    pub prune_min_reclaim_share: Option<f64>,
    /// Share of working window kept verbatim after compaction (default 0.20).
    #[serde(default)]
    pub keep_recent_share: Option<f64>,
    /// Extra tool names treated as protected (2x token budget).
    #[serde(default)]
    pub protected_tools: Vec<String>,
    /// Force pruning even below min_reclaim (used right before compaction).
    #[serde(default)]
    pub force_pre_compaction: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolOutputItem {
    pub call_id: String,
    pub tool: String,
    pub tokens: usize,
    #[serde(default)]
    pub is_error: bool,
    #[serde(default)]
    pub already_cleared: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextPlanRequest {
    pub limits: ModelLimits,
    #[serde(default)]
    pub options: ContextBudgetOptions,
    /// Last provider-measured total prompt+output tokens (0 if unmeasured).
    #[serde(default)]
    pub measured_anchor_tokens: usize,
    /// Estimated tokens added since the last provider measurement.
    #[serde(default)]
    pub unmeasured_delta_tokens: usize,
    /// Chronological list of tool outputs in the current transcript.
    #[serde(default)]
    pub tool_outputs: Vec<ToolOutputItem>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ContextPlanResponse {
    pub working_window: usize,
    pub reserve_tokens: usize,
    pub compaction_ceiling: usize,
    pub precompute_trigger: usize,
    pub keep_recent_tokens: usize,
    pub prune_protect_budget: usize,
    pub prune_min_reclaim: usize,
    pub anchored_tokens: usize,
    pub should_precompute: bool,
    pub should_compact: bool,
    pub prune_applied: bool,
    pub reclaimed_tokens: usize,
    pub prune_call_ids: Vec<String>,
}

/// Computes the effective working input window without hardcoding model ceilings.
/// Uses the smallest positive limit among `context_window`, `input_limit`, and `working_cap`.
pub fn resolve_working_window(limits: &ModelLimits) -> usize {
    let mut candidates = Vec::with_capacity(3);
    if limits.context_window > 0 {
        candidates.push(limits.context_window);
    }
    if let Some(v) = limits.input_limit {
        if v > 0 {
            candidates.push(v);
        }
    }
    if let Some(v) = limits.working_cap {
        if v > 0 {
            candidates.push(v);
        }
    }
    candidates.into_iter().min().unwrap_or(0)
}

/// Computes reserve tokens and compaction ceiling proportionally for any window size.
pub fn compute_ceiling(working_window: usize, opts: &ContextBudgetOptions) -> (usize, usize) {
    if working_window == 0 {
        return (0, 0);
    }

    let explicit_buffer = if let Some(pct) = opts.buffer_percent {
        if pct.is_finite() && pct > 0.0 && pct < 95.0 {
            Some(((working_window as f64) * (pct / 100.0)).round() as usize)
        } else {
            None
        }
    } else {
        opts.buffer_tokens
    };

    if let Some(buf) = explicit_buffer {
        if buf > 0 && buf < working_window {
            return (buf, working_window - buf);
        }
    }

    let share = opts
        .reserve_share
        .filter(|v| v.is_finite() && *v > 0.01 && *v < 0.75)
        .unwrap_or(DEFAULT_RESERVE_SHARE);
    let proportional = ((working_window as f64) * share).floor() as usize;
    let reserve = proportional.max(1).min(working_window.saturating_sub(1));
    (reserve, working_window.saturating_sub(reserve))
}

/// Plans proportional, tool-class-aware pruning across chronological tool outputs.
pub fn plan_context(req: &ContextPlanRequest) -> ContextPlanResponse {
    let working_window = resolve_working_window(&req.limits);
    let (reserve_tokens, compaction_ceiling) = compute_ceiling(working_window, &req.options);

    let precompute_trigger = ((compaction_ceiling as f64) * DEFAULT_PRECOMPUTE_TRIGGER_RATIO).floor() as usize;
    let keep_recent_share = req
        .options
        .keep_recent_share
        .filter(|v| v.is_finite() && *v > 0.05 && *v <= 0.45)
        .unwrap_or(DEFAULT_KEEP_RECENT_SHARE);
    let keep_recent_tokens = ((working_window as f64) * keep_recent_share).floor() as usize;

    let protect_share = req
        .options
        .prune_protect_share
        .filter(|v| v.is_finite() && *v > 0.02 && *v <= 0.60)
        .unwrap_or(DEFAULT_PRUNE_PROTECT_SHARE);
    let min_reclaim_share = req
        .options
        .prune_min_reclaim_share
        .filter(|v| v.is_finite() && *v >= 0.0 && *v <= 0.50)
        .unwrap_or(DEFAULT_PRUNE_MIN_RECLAIM_SHARE);

    let prune_protect_budget = ((working_window as f64) * protect_share).floor() as usize;
    let protected_class_budget = prune_protect_budget.saturating_mul(2);
    let prune_min_reclaim = ((working_window as f64) * min_reclaim_share).floor() as usize;

    let mut protected_set: HashSet<&str> = DEFAULT_PROTECTED_TOOLS.into_iter().collect();
    for extra in &req.options.protected_tools {
        protected_set.insert(extra.as_str());
    }

    // Walk backward (newest -> oldest) so recent tool outputs stay intact.
    let mut seen_tokens: usize = 0;
    let mut recent_errors_kept: usize = 0;
    let mut candidates: Vec<(&str, usize)> = Vec::new();
    let mut candidate_tokens: usize = 0;

    for item in req.tool_outputs.iter().rev() {
        if item.already_cleared || item.tokens == 0 {
            continue;
        }
        let is_protected_tool = protected_set.contains(item.tool.as_str());
        let protect_limit = if is_protected_tool {
            protected_class_budget
        } else {
            prune_protect_budget
        };

        // Keep the 3 most recent errors regardless of age so the agent sees active failures.
        if item.is_error && recent_errors_kept < 3 {
            recent_errors_kept += 1;
            seen_tokens = seen_tokens.saturating_add(item.tokens);
            continue;
        }

        if seen_tokens < protect_limit {
            seen_tokens = seen_tokens.saturating_add(item.tokens);
            continue;
        }

        candidates.push((item.call_id.as_str(), item.tokens));
        candidate_tokens = candidate_tokens.saturating_add(item.tokens);
    }

    let prune_applied = !candidates.is_empty()
        && (req.options.force_pre_compaction || candidate_tokens >= prune_min_reclaim);

    let (prune_call_ids, reclaimed_tokens) = if prune_applied {
        // Restore chronological order for deterministic output.
        let ids = candidates
            .into_iter()
            .rev()
            .map(|(id, _)| id.to_string())
            .collect();
        (ids, candidate_tokens)
    } else {
        (Vec::new(), 0)
    };

    let raw_anchored = req
        .measured_anchor_tokens
        .saturating_add(req.unmeasured_delta_tokens);
    let anchored_tokens = raw_anchored.saturating_sub(reclaimed_tokens);

    let should_compact = working_window > 0 && anchored_tokens >= compaction_ceiling;
    let should_precompute =
        working_window > 0 && !should_compact && anchored_tokens >= precompute_trigger;

    ContextPlanResponse {
        working_window,
        reserve_tokens,
        compaction_ceiling,
        precompute_trigger,
        keep_recent_tokens,
        prune_protect_budget,
        prune_min_reclaim,
        anchored_tokens,
        should_precompute,
        should_compact,
        prune_applied,
        reclaimed_tokens,
        prune_call_ids,
    }
}

/// UTF-8 char-boundary-safe head+tail clipper for progressive transcript shortening.
#[allow(dead_code)]
pub fn clip_head_tail(text: &str, max_chars: usize) -> String {
    let total_chars = text.chars().count();
    if max_chars == 0 || total_chars <= max_chars {
        return text.to_string();
    }
    let half = (max_chars / 2).max(1);
    let head: String = text.chars().take(half).collect();
    let tail: String = text.chars().skip(total_chars.saturating_sub(half)).collect();
    let omitted = total_chars.saturating_sub(half.saturating_mul(2));
    format!("{head}\n... [{omitted} chars omitted] ...\n{tail}")
}

/// Fast UTF-8 byte-aware token estimator matching common BPE (~4 chars/token).
#[allow(dead_code)]
pub fn estimate_text_tokens(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    text.chars().count().div_ceil(4)
}

pub fn plan_from_json(raw: &str) -> Result<String, String> {
    let req: ContextPlanRequest =
        serde_json::from_str(raw).map_err(|e| format!("invalid context plan JSON: {e}"))?;
    let resp = plan_context(&req);
    serde_json::to_string(&resp).map_err(|e| format!("failed to serialize context plan: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str, tool: &str, tokens: usize, is_error: bool) -> ToolOutputItem {
        ToolOutputItem {
            call_id: id.to_string(),
            tool: tool.to_string(),
            tokens,
            is_error,
            already_cleared: false,
        }
    }

    #[test]
    fn scales_proportionally_across_128k_200k_1m_and_2m_without_hardcoding() {
        for window in [32_000usize, 128_000, 200_000, 400_000, 1_000_000, 2_000_000] {
            let plan = plan_context(&ContextPlanRequest {
                limits: ModelLimits {
                    context_window: window,
                    input_limit: None,
                    working_cap: None,
                },
                options: ContextBudgetOptions::default(),
                measured_anchor_tokens: 0,
                unmeasured_delta_tokens: 0,
                tool_outputs: vec![],
            });
            assert_eq!(plan.working_window, window);
            assert_eq!(plan.reserve_tokens, ((window as f64) * 0.15).floor() as usize);
            assert_eq!(plan.compaction_ceiling, window - plan.reserve_tokens);
            assert_eq!(plan.prune_protect_budget, ((window as f64) * 0.20).floor() as usize);
            assert_eq!(plan.prune_min_reclaim, ((window as f64) * 0.05).floor() as usize);
        }
    }

    #[test]
    fn honors_min_of_context_window_input_limit_and_working_cap() {
        let plan = plan_context(&ContextPlanRequest {
            limits: ModelLimits {
                context_window: 1_048_576,
                input_limit: Some(500_000),
                working_cap: Some(400_000),
            },
            options: ContextBudgetOptions::default(),
            measured_anchor_tokens: 350_000,
            unmeasured_delta_tokens: 10_000,
            tool_outputs: vec![],
        });
        assert_eq!(plan.working_window, 400_000);
        assert_eq!(plan.compaction_ceiling, 340_000);
        assert!(plan.should_compact);
    }

    #[test]
    fn protects_mutating_tools_and_recent_errors_while_pruning_old_reads() {
        // 200k window => protect_budget = 40k, protected_class = 80k, min_reclaim = 10k
        let plan = plan_context(&ContextPlanRequest {
            limits: ModelLimits {
                context_window: 200_000,
                input_limit: None,
                working_cap: None,
            },
            options: ContextBudgetOptions::default(),
            measured_anchor_tokens: 120_000,
            unmeasured_delta_tokens: 5_000,
            tool_outputs: vec![
                item("c1", "read_file", 25_000, false), // old read -> pruned
                item("c2", "edit", 15_000, false),      // mutating tool within 2x budget -> kept
                item("c3", "bash", 10_000, true),       // recent error -> kept
                item("c4", "read_file", 45_000, false), // newest read -> fills 40k protect budget
            ],
        });
        assert!(plan.prune_applied);
        assert_eq!(plan.prune_call_ids, vec!["c1"]);
        assert_eq!(plan.reclaimed_tokens, 25_000);
        assert_eq!(plan.anchored_tokens, 100_000);
    }

    #[test]
    fn one_million_window_does_not_prematurely_prune_at_40k() {
        // 1M window => protect_budget = 200k; 90k of reads must NOT be pruned.
        let plan = plan_context(&ContextPlanRequest {
            limits: ModelLimits {
                context_window: 1_000_000,
                input_limit: None,
                working_cap: None,
            },
            options: ContextBudgetOptions::default(),
            measured_anchor_tokens: 90_000,
            unmeasured_delta_tokens: 0,
            tool_outputs: vec![
                item("r1", "read_file", 45_000, false),
                item("r2", "read_file", 45_000, false),
            ],
        });
        assert!(!plan.prune_applied);
        assert!(plan.prune_call_ids.is_empty());
    }

    #[test]
    fn clip_head_tail_is_utf8_safe() {
        let s = "🚀".repeat(50) + &"αβγδ".repeat(50);
        let clipped = clip_head_tail(&s, 20);
        assert!(clipped.contains("chars omitted"));
        assert!(clipped.starts_with("🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀"));
    }

    #[test]
    fn json_roundtrip_works() {
        let input = r#"{"limits":{"contextWindow":200000},"measuredAnchorTokens":180000}"#;
        let out = plan_from_json(input).expect("valid json");
        let parsed: ContextPlanResponse = serde_json::from_str(&out).expect("parse response");
        assert!(parsed.should_compact);
        assert_eq!(parsed.working_window, 200_000);
    }
}
