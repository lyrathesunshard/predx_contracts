use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

declare_id!("FXbWuSem7muWwsrW36zpmtquF2yWiPJWcy2cBmpmhCEo");

#[program]
pub mod predx_staking {
    use super::*;

    pub fn initialize_staking(ctx: Context<InitializeStaking>) -> Result<()> {
        let config = &mut ctx.accounts.staking_config;
        config.admin = ctx.accounts.admin.key();
        config.token_mint = ctx.accounts.token_mint.key();
        config.vault = ctx.accounts.vault.key();
        config.total_staked = 0;
        config.total_stakers = 0;
        config.bump = ctx.bumps.staking_config;

        Ok(())
    }

    pub fn stake(ctx: Context<Stake>, amount: u64, lock_period: u8) -> Result<()> {
        require!(amount > 0, StakingError::ZeroAmount);
        require!(lock_period <= 4, StakingError::InvalidLockPeriod);

        let lock_duration = match lock_period {
            0 => 0_i64,             // Flexible (no lock)
            1 => 30 * 86400,       // 30 days
            2 => 90 * 86400,       // 90 days
            3 => 180 * 86400,      // 180 days
            4 => 365 * 86400,      // 365 days
            _ => return Err(StakingError::InvalidLockPeriod.into()),
        };

        let clock = Clock::get()?;
        let now = clock.unix_timestamp;

        // Transfer tokens to staking vault
        let cpi_accounts = Transfer {
            from: ctx.accounts.user_token_account.to_account_info(),
            to: ctx.accounts.vault.to_account_info(),
            authority: ctx.accounts.user.to_account_info(),
        };
        let cpi_program = ctx.accounts.token_program.to_account_info();
        token::transfer(CpiContext::new(cpi_program, cpi_accounts), amount)?;

        // Update stake account
        let stake_account = &mut ctx.accounts.stake_account;
        let is_new = stake_account.amount == 0;

        stake_account.user = ctx.accounts.user.key();
        stake_account.staking_config = ctx.accounts.staking_config.key();
        stake_account.amount = stake_account
            .amount
            .checked_add(amount)
            .ok_or(StakingError::Overflow)?;
        stake_account.lock_period = lock_period;
        stake_account.lock_start = now;
        stake_account.lock_end = if lock_duration > 0 {
            now.checked_add(lock_duration).ok_or(StakingError::Overflow)?
        } else {
            0 // Flexible: no lock end
        };
        stake_account.bump = ctx.bumps.stake_account;

        // Update global state
        let config = &mut ctx.accounts.staking_config;
        config.total_staked = config
            .total_staked
            .checked_add(amount)
            .ok_or(StakingError::Overflow)?;
        if is_new {
            config.total_stakers = config
                .total_stakers
                .checked_add(1)
                .ok_or(StakingError::Overflow)?;
        }

        Ok(())
    }

    pub fn unstake(ctx: Context<Unstake>, amount: u64) -> Result<()> {
        require!(amount > 0, StakingError::ZeroAmount);

        let stake_account = &ctx.accounts.stake_account;
        require!(amount <= stake_account.amount, StakingError::InsufficientStake);

        // Check lock period
        if stake_account.lock_end > 0 {
            let clock = Clock::get()?;
            require!(
                clock.unix_timestamp >= stake_account.lock_end,
                StakingError::StillLocked
            );
        }

        // Transfer tokens back from vault via PDA signing
        let bump = ctx.accounts.staking_config.bump;
        let signer_seeds: &[&[&[u8]]] = &[&[b"staking_config", &[bump]]];

        let cpi_accounts = Transfer {
            from: ctx.accounts.vault.to_account_info(),
            to: ctx.accounts.user_token_account.to_account_info(),
            authority: ctx.accounts.staking_config.to_account_info(),
        };
        let cpi_program = ctx.accounts.token_program.to_account_info();
        token::transfer(
            CpiContext::new_with_signer(cpi_program, cpi_accounts, signer_seeds),
            amount,
        )?;

        // Update stake account
        let stake_account = &mut ctx.accounts.stake_account;
        stake_account.amount = stake_account
            .amount
            .checked_sub(amount)
            .ok_or(StakingError::Overflow)?;

        // Update global state
        let config = &mut ctx.accounts.staking_config;
        config.total_staked = config
            .total_staked
            .checked_sub(amount)
            .ok_or(StakingError::Overflow)?;
        if stake_account.amount == 0 {
            config.total_stakers = config
                .total_stakers
                .checked_sub(1)
                .ok_or(StakingError::Overflow)?;
        }

        Ok(())
    }

    pub fn restake(ctx: Context<Restake>, new_lock_period: u8) -> Result<()> {
        require!(new_lock_period <= 4, StakingError::InvalidLockPeriod);

        let stake_account = &mut ctx.accounts.stake_account;
        require!(stake_account.amount > 0, StakingError::ZeroAmount);
        require!(
            new_lock_period >= stake_account.lock_period,
            StakingError::CannotReduceLock
        );

        let lock_duration = match new_lock_period {
            0 => 0_i64,
            1 => 30 * 86400,
            2 => 90 * 86400,
            3 => 180 * 86400,
            4 => 365 * 86400,
            _ => return Err(StakingError::InvalidLockPeriod.into()),
        };

        let clock = Clock::get()?;
        let now = clock.unix_timestamp;

        stake_account.lock_period = new_lock_period;
        stake_account.lock_start = now;
        stake_account.lock_end = if lock_duration > 0 {
            now.checked_add(lock_duration).ok_or(StakingError::Overflow)?
        } else {
            0
        };

        Ok(())
    }
}

// --- Account Structs ---

#[derive(Accounts)]
pub struct InitializeStaking<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    pub token_mint: Account<'info, anchor_spl::token::Mint>,

    #[account(
        init,
        payer = admin,
        space = 8 + 32 + 32 + 32 + 8 + 4 + 1,
        seeds = [b"staking_config"],
        bump
    )]
    pub staking_config: Account<'info, StakingConfig>,

    #[account(
        init,
        payer = admin,
        token::mint = token_mint,
        token::authority = staking_config,
        seeds = [b"staking_vault"],
        bump
    )]
    pub vault: Account<'info, TokenAccount>,

    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct Stake<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(
        mut,
        seeds = [b"staking_config"],
        bump = staking_config.bump
    )]
    pub staking_config: Account<'info, StakingConfig>,

    #[account(
        mut,
        seeds = [b"staking_vault"],
        bump,
        constraint = vault.mint == staking_config.token_mint @ StakingError::MintMismatch
    )]
    pub vault: Account<'info, TokenAccount>,

    #[account(
        mut,
        constraint = user_token_account.mint == staking_config.token_mint @ StakingError::MintMismatch
    )]
    pub user_token_account: Account<'info, TokenAccount>,

    #[account(
        init_if_needed,
        payer = user,
        space = 8 + 32 + 32 + 8 + 1 + 8 + 8 + 1,
        seeds = [b"stake", staking_config.key().as_ref(), user.key().as_ref()],
        bump
    )]
    pub stake_account: Account<'info, StakeAccount>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Unstake<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(
        mut,
        seeds = [b"staking_config"],
        bump = staking_config.bump
    )]
    pub staking_config: Account<'info, StakingConfig>,

    #[account(
        mut,
        seeds = [b"staking_vault"],
        bump,
        constraint = vault.mint == staking_config.token_mint @ StakingError::MintMismatch
    )]
    pub vault: Account<'info, TokenAccount>,

    #[account(
        mut,
        constraint = user_token_account.mint == staking_config.token_mint @ StakingError::MintMismatch
    )]
    pub user_token_account: Account<'info, TokenAccount>,

    #[account(
        mut,
        seeds = [b"stake", staking_config.key().as_ref(), user.key().as_ref()],
        bump = stake_account.bump,
        has_one = user
    )]
    pub stake_account: Account<'info, StakeAccount>,

    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Restake<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(
        seeds = [b"staking_config"],
        bump = staking_config.bump
    )]
    pub staking_config: Account<'info, StakingConfig>,

    #[account(
        mut,
        seeds = [b"stake", staking_config.key().as_ref(), user.key().as_ref()],
        bump = stake_account.bump,
        has_one = user
    )]
    pub stake_account: Account<'info, StakeAccount>,
}

// --- State ---

#[account]
pub struct StakingConfig {
    pub admin: Pubkey,       // 32
    pub token_mint: Pubkey,  // 32
    pub vault: Pubkey,       // 32
    pub total_staked: u64,   // 8
    pub total_stakers: u32,  // 4
    pub bump: u8,            // 1
}

#[account]
pub struct StakeAccount {
    pub user: Pubkey,            // 32
    pub staking_config: Pubkey,  // 32
    pub amount: u64,             // 8
    pub lock_period: u8,         // 1  (0=flex, 1=30d, 2=90d, 3=180d, 4=365d)
    pub lock_start: i64,         // 8
    pub lock_end: i64,           // 8
    pub bump: u8,                // 1
}

// --- Errors ---

#[error_code]
pub enum StakingError {
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Invalid lock period (0-4)")]
    InvalidLockPeriod,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("Insufficient staked balance")]
    InsufficientStake,
    #[msg("Tokens are still locked")]
    StillLocked,
    #[msg("Cannot reduce lock period")]
    CannotReduceLock,
    #[msg("Token mint mismatch")]
    MintMismatch,
}
