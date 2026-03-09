# PredX Smart Contracts

Solana smart contracts for the PredX decentralized prediction market platform, built with [Anchor](https://www.anchor-lang.com/) 0.30.1.

## Programs

### `predx_contracts` — Prediction Market
**Program ID:** `EuyZcX2VakboRLLCJfqzhWqEP77y11Mb1dKmbTYavYDh`

Manages the full lifecycle of prediction markets: creation, staking on outcomes, resolution, reward distribution, and fee withdrawal.

#### Instructions

| Instruction | Description |
|---|---|
| `initialize` | Create a new prediction market with a token mint, fee, and number of options |
| `join` | Stake tokens on a specific outcome option |
| `resolve` | Authority resolves the prediction by declaring the winning option |
| `claim` | Winner claims their proportional reward from the pool |
| `withdraw_fee` | Authority withdraws the platform fee after resolution |

#### Accounts (PDAs)

| Account | Seeds | Description |
|---|---|---|
| `PredictionState` | `["prediction", authority, id_le_bytes]` | Prediction metadata and pool state |
| Vault (`TokenAccount`) | `["vault", prediction]` | SPL token vault holding all staked tokens; authority is the prediction PDA |
| `UserBet` | `["bet", prediction, user]` | Per-user stake record; closed on claim (refunds rent to user) |

#### Reward Formula

```
fee_amount       = total_pool * fee_basis_points / 10000
distributable    = total_pool - fee_amount
user_reward      = user_stake / total_on_winner * distributable
```

#### `PredictionState` Fields

| Field | Type | Description |
|---|---|---|
| `authority` | `Pubkey` | Creator; only they can resolve and withdraw fees |
| `token_mint` | `Pubkey` | SPL token used for staking |
| `vault` | `Pubkey` | Token vault address |
| `status` | `PredictionStatus` | `Open` → `Resolved` |
| `options_count` | `u8` | Number of outcome options (max 10) |
| `winning_option` | `u8` | Set on resolve |
| `fee_basis_points` | `u16` | Platform fee (e.g. 500 = 5%) |
| `total_pool` | `u64` | Total tokens staked across all options |
| `option_totals` | `[u64; 10]` | Per-option stake totals |
| `id` | `u64` | Unique ID used in PDA derivation |
| `fees_withdrawn` | `bool` | Guard against double fee withdrawal |

---

### `predx_staking` — Token Staking
**Program ID:** `FXbWuSem7muWwsrW36zpmtquF2yWiPJWcy2cBmpmhCEo`

Standalone token staking program supporting flexible and time-locked staking tiers.

#### Instructions

| Instruction | Description |
|---|---|
| `initialize_staking` | Admin creates the global staking config and vault |
| `stake` | User stakes tokens with an optional lock period |
| `unstake` | User withdraws tokens (must be past lock end) |
| `restake` | User extends or upgrades their lock period (cannot reduce) |

#### Lock Periods

| Code | Duration |
|---|---|
| `0` | Flexible (no lock) |
| `1` | 30 days |
| `2` | 90 days |
| `3` | 180 days |
| `4` | 365 days |

#### Accounts (PDAs)

| Account | Seeds | Description |
|---|---|---|
| `StakingConfig` | `["staking_config"]` | Global config: admin, mint, vault, totals |
| Vault (`TokenAccount`) | `["staking_vault"]` | SPL token vault; authority is staking config PDA |
| `StakeAccount` | `["stake", staking_config, user]` | Per-user stake: amount, lock period, timestamps |

---

## Development

### Prerequisites

- [Anchor CLI](https://www.anchor-lang.com/docs/installation) 0.30.1
- [Solana CLI](https://docs.solana.com/cli/install-solana-cli-tools)
- Node.js + Yarn

### Build

```bash
anchor build
```

> **Note:** Anchor 0.30.1 IDL generation may fail with newer Rust nightlies due to a `proc_macro::Span` API change. Workarounds:
> - Use `anchor test --skip-build` after a manual `cargo build-sbf`
> - Cargo.lock v4 is incompatible with the SBF toolchain (Rust 1.75). Fix: `sed -i 's/^version = 4$/version = 3/' Cargo.lock`

### Test

```bash
anchor test
```

Tests are located in `tests/` and use Mocha with a 1,000,000 ms timeout (to accommodate devnet latency).

### Deploy

```bash
anchor deploy
```

Configured for **Devnet** (`Anchor.toml`). Wallet path: `~/.config/solana/id.json`.

### Utility Scripts

- `scripts/mint_token.ts` — Mint SPL tokens for testing

---

## Project Structure

```
predx_contracts/
├── programs/
│   ├── predx_contracts/src/lib.rs   # Prediction market program
│   └── predx_staking/src/lib.rs     # Token staking program
├── tests/
│   ├── predx_contracts.js           # Unit/integration tests
│   └── e2e_flow.js                  # End-to-end flow tests
├── scripts/
│   └── mint_token.ts                # Token minting utility
├── Anchor.toml
└── Cargo.toml
```
