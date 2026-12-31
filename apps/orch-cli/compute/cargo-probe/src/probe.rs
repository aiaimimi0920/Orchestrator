pub const RECEIPT: &str = "orch-cloud-cargo:333338333350000";

const fn sum_squares(n: u64) -> u64 {
    n * (n + 1) * (2 * n + 1) / 6
}

const _: () = assert!(sum_squares(100_000) == 333_338_333_350_000);
