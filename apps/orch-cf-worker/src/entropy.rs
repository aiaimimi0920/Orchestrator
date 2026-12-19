use super::*;
use worker::wasm_bindgen::JsCast;

pub(super) struct EdgeClock;
impl EntropyClock for EdgeClock {
    fn now_ms(&self) -> u64 {
        Date::now().as_millis()
    }
    fn fill_entropy(&self, dest: &mut [u8]) {
        // Token and envelope keys must never be seeded from time or counters.
        assert!(
            fill_webcrypto_random_bytes(dest),
            "WebCrypto getRandomValues unavailable"
        );
    }
}

fn fill_webcrypto_random_bytes(dest: &mut [u8]) -> bool {
    let Ok(crypto) = worker::js_sys::Reflect::get(&worker::js_sys::global(), &"crypto".into())
    else {
        return false;
    };
    let Ok(get_random_fn) = worker::js_sys::Reflect::get(&crypto, &"getRandomValues".into())
        .and_then(|v| v.dyn_into::<worker::js_sys::Function>())
    else {
        return false;
    };
    for chunk in dest.chunks_mut(65_536) {
        let arr = worker::js_sys::Uint8Array::new_with_length(chunk.len() as u32);
        if get_random_fn.call1(&crypto, &arr).is_err() {
            return false;
        }
        arr.copy_to(chunk);
    }
    true
}
