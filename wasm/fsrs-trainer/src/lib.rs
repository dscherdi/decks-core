//! Trains FSRS-6 or FSRS-7 parameters with the `fsrs` crate (BSD-3-Clause) inside a single-threaded WebAssembly module.
//! Input is one review history per card as flat arrays, as decks-core's `packHistories` writes them.

use fsrs::{
    CardPrefix, CardPrefixes, CardReviews, ComputeParametersInput, ComputeParametersVersion, DEFAULT_PARAMETERS,
    FSRS, FSRS6_DEFAULT_PARAMETERS, FSRSError, FSRSReview, ItemProgress, TrainingConfig,
    compute_parameters_from_card_prefixes,
};

const FSRS6_PARAM_COUNT: usize = 21;
const FSRS7_PARAM_COUNT: usize = 34;
/// Metric slots after the parameters: log loss and RMSE(bins) with the defaults, then with the trained ones.
const METRIC_COUNT: usize = 4;

const FLAG_EVALUATE: u32 = 1;
const FLAG_NO_SHORT_TERM: u32 = 2;
const FLAG_FSRS7: u32 = 4;

const STATUS_OK: i32 = 0;
const STATUS_MALFORMED_INPUT: i32 = 1;

const PHASE_PARSED: u32 = 1;
const PHASE_EVALUATE_BEFORE: u32 = 2;
const PHASE_TRAIN: u32 = 3;
const PHASE_EVALUATE_AFTER: u32 = 4;

fn status_of(error: FSRSError) -> i32 {
    match error {
        FSRSError::NotEnoughData => 2,
        FSRSError::Interrupted => 3,
        FSRSError::InvalidParameters => 4,
        FSRSError::OptimalNotFound => 5,
        FSRSError::InvalidInput => 6,
        FSRSError::InvalidDeckSize => 7,
    }
}

#[cfg(target_arch = "wasm32")]
mod host {
    #[link(wasm_import_module = "env")]
    unsafe extern "C" {
        /// Returns 0 to stop: honoured between phases and during evaluation.
        fn fsrs_progress(phase: u32, current: u32, total: u32) -> i32;
        fn fsrs_log(ptr: *const u8, len: usize);
    }

    pub fn progress(phase: u32, current: u32, total: u32) -> bool {
        unsafe { fsrs_progress(phase, current, total) != 0 }
    }

    pub fn log(message: &str) {
        unsafe { fsrs_log(message.as_ptr(), message.len()) }
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod host {
    pub fn progress(_phase: u32, _current: u32, _total: u32) -> bool {
        true
    }

    pub fn log(message: &str) {
        eprintln!("{message}");
    }
}

#[derive(Clone, Copy)]
enum Model {
    Fsrs6,
    Fsrs7,
}

impl Model {
    fn of(flags: u32) -> Self {
        if flags & FLAG_FSRS7 != 0 { Model::Fsrs7 } else { Model::Fsrs6 }
    }

    fn param_count(self) -> usize {
        match self {
            Model::Fsrs6 => FSRS6_PARAM_COUNT,
            Model::Fsrs7 => FSRS7_PARAM_COUNT,
        }
    }

    fn defaults(self) -> &'static [f32] {
        match self {
            Model::Fsrs6 => &FSRS6_DEFAULT_PARAMETERS,
            Model::Fsrs7 => &DEFAULT_PARAMETERS,
        }
    }

    fn version(self) -> ComputeParametersVersion {
        match self {
            Model::Fsrs6 => ComputeParametersVersion::Fsrs6,
            Model::Fsrs7 => ComputeParametersVersion::Fsrs7,
        }
    }
}

fn install_panic_hook() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| std::panic::set_hook(Box::new(|info| host::log(&format!("panic: {info}")))));
}

/// The crate's training input, oldest first: FSRS-6 takes each review after a card's first whose gap rounds to a day or more,
/// in whole days; FSRS-7 takes every review after the first, same-day ones too, with the gaps as given.
fn card_prefixes(
    lengths: &[u32],
    ratings: &[u8],
    deltas: &[f32],
    start_days: Option<&[f64]>,
    model: Model,
) -> Option<CardPrefixes> {
    if ratings.len() != deltas.len() || start_days.is_some_and(|s| s.len() != lengths.len()) {
        return None;
    }
    let mut cards = Vec::with_capacity(lengths.len());
    let mut keyed: Vec<(f64, CardPrefix)> = Vec::new();
    let mut at = 0usize;
    for (index, &n) in lengths.iter().enumerate() {
        let n = n as usize;
        let end = at.checked_add(n)?;
        if n == 0 || end > ratings.len() {
            return None;
        }
        let mut reviews = Vec::with_capacity(n);
        let mut time = start_days.map_or(0.0, |s| s[index]);
        for i in 0..n {
            let rating = ratings[at + i] as u32;
            let delta_t = if i == 0 { 0.0 } else { deltas[at + i] };
            if !(1..=4).contains(&rating) || !delta_t.is_finite() || delta_t < 0.0 {
                return None;
            }
            time += delta_t as f64;
            let delta_t = match model {
                Model::Fsrs6 => delta_t.round(),
                Model::Fsrs7 => delta_t,
            };
            if i > 0 && (matches!(model, Model::Fsrs7) || delta_t >= 1.0) {
                keyed.push((time, CardPrefix { card_index: index as u32, len: i as u32 + 1 }));
            }
            reviews.push(FSRSReview { rating, delta_t });
        }
        at = end;
        cards.push(CardReviews { card_id: index as i64, reviews });
    }
    if at != ratings.len() {
        return None;
    }
    if start_days.is_some() {
        keyed.sort_by(|a, b| a.0.total_cmp(&b.0));
    }
    Some(CardPrefixes { cards, prefixes: keyed.into_iter().map(|(_, prefix)| prefix).collect() })
}

fn evaluation_progress(phase: u32) -> impl FnMut(ItemProgress) -> bool {
    let mut next_report = 0usize;
    move |p: ItemProgress| {
        if p.current >= next_report || p.current == p.total {
            next_report = p.current + (p.total / 50).max(1);
            host::progress(phase, p.current as u32, p.total as u32)
        } else {
            true
        }
    }
}

fn evaluate(prefixes: &CardPrefixes, parameters: &[f32], phase: u32) -> Result<(f32, f32), FSRSError> {
    let evaluation = FSRS::new(parameters)?.evaluate_from_card_prefixes(prefixes, evaluation_progress(phase))?;
    Ok((evaluation.log_loss, evaluation.rmse_bins))
}

fn train(prefixes: &CardPrefixes, num_epochs: u32, learning_rate: f32, flags: u32, out: &mut [f32]) -> Result<(), FSRSError> {
    let model = Model::of(flags);
    let n = model.param_count();
    let evaluate_too = flags & FLAG_EVALUATE != 0;
    if evaluate_too {
        (out[n], out[n + 1]) = evaluate(prefixes, model.defaults(), PHASE_EVALUATE_BEFORE)?;
    }
    let input = ComputeParametersInput {
        train_set: Vec::new(),
        card_ids: None,
        progress: None,
        enable_short_term: flags & FLAG_NO_SHORT_TERM == 0,
        enable_sched_penalties: matches!(model, Model::Fsrs7),
        model_version: model.version(),
        num_relearning_steps: None,
        training_config: Some(TrainingConfig {
            num_epochs: num_epochs as usize,
            learning_rate: learning_rate as f64,
            ..TrainingConfig::default()
        }),
    };
    let total = prefixes.prefixes.len() as u32;
    if !host::progress(PHASE_TRAIN, 0, total) {
        return Err(FSRSError::Interrupted);
    }
    let parameters = compute_parameters_from_card_prefixes(prefixes, input)?;
    if !host::progress(PHASE_TRAIN, total, total) {
        return Err(FSRSError::Interrupted);
    }
    if parameters.len() != n {
        return Err(FSRSError::InvalidParameters);
    }
    out[..n].copy_from_slice(&parameters);
    if evaluate_too {
        (out[n + 2], out[n + 3]) = evaluate(prefixes, &parameters, PHASE_EVALUATE_AFTER)?;
    }
    Ok(())
}

const ALLOC_ALIGN: usize = 8;

/// Allocates `len` bytes for the host to fill; 0 when it cannot.
#[unsafe(no_mangle)]
pub extern "C" fn fsrs_alloc(len: usize) -> *mut u8 {
    let Ok(layout) = std::alloc::Layout::from_size_align(len.max(1), ALLOC_ALIGN) else {
        return std::ptr::null_mut();
    };
    unsafe { std::alloc::alloc(layout) }
}

/// # Safety
/// `ptr` must come from `fsrs_alloc(len)` and be freed once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fsrs_free(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    let layout = std::alloc::Layout::from_size_align(len.max(1), ALLOC_ALIGN).unwrap();
    unsafe { std::alloc::dealloc(ptr, layout) }
}

/// # Safety
/// The pointers must cover `history_count` lengths (and start days, unless null) and `review_count` ratings and deltas.
unsafe fn histories(
    lengths: *const u32,
    history_count: usize,
    ratings: *const u8,
    deltas: *const f32,
    review_count: usize,
    start_days: *const f64,
    model: Model,
) -> Option<CardPrefixes> {
    unsafe {
        card_prefixes(
            std::slice::from_raw_parts(lengths, history_count),
            std::slice::from_raw_parts(ratings, review_count),
            std::slice::from_raw_parts(deltas, review_count),
            (!start_days.is_null()).then(|| std::slice::from_raw_parts(start_days, history_count)),
            model,
        )
    }
}

/// Trains FSRS-6 parameters, or FSRS-7 ones with `FLAG_FSRS7`; writes them and the 4 metrics to `out`; returns 0 for success.
/// # Safety: see `histories`; `out` must hold 25 floats (FSRS-6) or 38 (FSRS-7).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fsrs_train_histories(
    lengths: *const u32,
    history_count: usize,
    ratings: *const u8,
    deltas: *const f32,
    review_count: usize,
    start_days: *const f64,
    out: *mut f32,
    num_epochs: u32,
    learning_rate: f32,
    flags: u32,
) -> i32 {
    install_panic_hook();
    let model = Model::of(flags);
    let out = unsafe { std::slice::from_raw_parts_mut(out, model.param_count() + METRIC_COUNT) };
    out.fill(f32::NAN);
    let Some(prefixes) = (unsafe { histories(lengths, history_count, ratings, deltas, review_count, start_days, model) }) else {
        return STATUS_MALFORMED_INPUT;
    };
    let total = prefixes.prefixes.len() as u32;
    if !host::progress(PHASE_PARSED, total, total) {
        return status_of(FSRSError::Interrupted);
    }
    match train(&prefixes, num_epochs, learning_rate, flags, out) {
        Ok(()) => STATUS_OK,
        Err(error) => status_of(error),
    }
}

/// Scores 17, 19 or 21 parameters, or 34 with `FLAG_FSRS7` (none: the defaults); writes log loss and RMSE(bins) to `out`.
/// # Safety: see `histories`; `params` must hold `param_count` floats and `out` two.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fsrs_evaluate_histories(
    lengths: *const u32,
    history_count: usize,
    ratings: *const u8,
    deltas: *const f32,
    review_count: usize,
    start_days: *const f64,
    params: *const f32,
    param_count: usize,
    out: *mut f32,
    flags: u32,
) -> i32 {
    install_panic_hook();
    let out = unsafe { std::slice::from_raw_parts_mut(out, 2) };
    out.fill(f32::NAN);
    let model = Model::of(flags);
    if param_count != 0 && (param_count == FSRS7_PARAM_COUNT) != matches!(model, Model::Fsrs7) {
        return status_of(FSRSError::InvalidParameters);
    }
    let parameters: &[f32] =
        if param_count == 0 { model.defaults() } else { unsafe { std::slice::from_raw_parts(params, param_count) } };
    let Some(prefixes) = (unsafe { histories(lengths, history_count, ratings, deltas, review_count, start_days, model) }) else {
        return STATUS_MALFORMED_INPUT;
    };
    match evaluate(&prefixes, parameters, PHASE_EVALUATE_AFTER) {
        Ok((loss, rmse)) => {
            out[0] = loss;
            out[1] = rmse;
            STATUS_OK
        }
        Err(error) => status_of(error),
    }
}
