use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

declare_id!("EuyZcX2VakboRLLCJfqzhWqEP77y11Mb1dKmbTYavYDh");

#[program]
pub mod predx_contracts {
    use super::*;

    pub fn initialize(
        ctx: Context<Initialize>,
        id: u64,
        fee_basis_points: u16,
        options_count: u8,
    ) -> Result<()> {
        let prediction = &mut ctx.accounts.prediction;
        prediction.authority = ctx.accounts.authority.key();
        prediction.token_mint = ctx.accounts.token_mint.key();
        prediction.vault = ctx.accounts.vault.key();
        prediction.status = PredictionStatus::Open;
        prediction.options_count = options_count;
        prediction.fee_basis_points = fee_basis_points;
        prediction.total_pool = 0;
        prediction.bump = ctx.bumps.prediction;
        prediction.id = id;
        prediction.fees_withdrawn = false;

        Ok(())
    }

    pub fn join(ctx: Context<Join>, option_index: u8, amount: u64) -> Result<()> {
        require!(option_index < ctx.accounts.prediction.options_count, CustomError::InvalidOption);

        // Transfer tokens to vault
        let cpi_accounts = Transfer {
            from: ctx.accounts.user_token_account.to_account_info(),
            to: ctx.accounts.vault.to_account_info(),
            authority: ctx.accounts.user.to_account_info(),
        };
        let cpi_program = ctx.accounts.token_program.to_account_info();
        token::transfer(CpiContext::new(cpi_program, cpi_accounts), amount)?;

        // Update Prediction State
        let prediction = &mut ctx.accounts.prediction;
        prediction.total_pool = prediction
            .total_pool
            .checked_add(amount)
            .ok_or(CustomError::Overflow)?;

        prediction.option_totals[option_index as usize] = prediction.option_totals
            [option_index as usize]
            .checked_add(amount)
            .ok_or(CustomError::Overflow)?;

        // Update User Bet
        let user_bet = &mut ctx.accounts.user_bet;
        user_bet.user = ctx.accounts.user.key();
        user_bet.prediction = prediction.key();
        user_bet.option_index = option_index;
        user_bet.amount = user_bet
            .amount
            .checked_add(amount)
            .ok_or(CustomError::Overflow)?;
        user_bet.claimed = false;
        user_bet.bump = ctx.bumps.user_bet;

        Ok(())
    }

    pub fn resolve(ctx: Context<Resolve>, winning_option: u8) -> Result<()> {
        require!(
            ctx.accounts.prediction.status == PredictionStatus::Open,
            CustomError::PredictionNotOpen
        );
        require!(
            winning_option < ctx.accounts.prediction.options_count,
            CustomError::InvalidOption
        );

        let prediction = &mut ctx.accounts.prediction;
        prediction.status = PredictionStatus::Resolved;
        prediction.winning_option = winning_option;

        Ok(())
    }

    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let prediction = &ctx.accounts.prediction;
        let user_bet = &mut ctx.accounts.user_bet;

        require!(
            prediction.status == PredictionStatus::Resolved,
            CustomError::PredictionNotResolved
        );
        require!(
            user_bet.option_index == prediction.winning_option,
            CustomError::UserLost
        );
        require!(!user_bet.claimed, CustomError::AlreadyClaimed);

        // Calculate Reward
        let total_on_winner = prediction.option_totals[prediction.winning_option as usize];
        require!(total_on_winner > 0, CustomError::NoWinningBets);

        let fee_amount =
            (prediction.total_pool as u128 * prediction.fee_basis_points as u128 / 10000) as u64;
        let distributable_pool = prediction.total_pool - fee_amount;

        let reward_u128 =
            user_bet.amount as u128 * distributable_pool as u128 / total_on_winner as u128;
        require!(reward_u128 <= u64::MAX as u128, CustomError::Overflow);
        let reward = reward_u128 as u64;

        // Transfer Reward from Vault to User via PDA signing
        let authority_key = prediction.authority;
        let id_bytes = prediction.id.to_le_bytes();
        let bump = prediction.bump;
        let signer_seeds: &[&[&[u8]]] = &[&[
            b"prediction",
            authority_key.as_ref(),
            &id_bytes,
            &[bump],
        ]];

        let cpi_accounts = Transfer {
            from: ctx.accounts.vault.to_account_info(),
            to: ctx.accounts.user_token_account.to_account_info(),
            authority: ctx.accounts.prediction.to_account_info(),
        };
        let cpi_program = ctx.accounts.token_program.to_account_info();
        token::transfer(
            CpiContext::new_with_signer(cpi_program, cpi_accounts, signer_seeds),
            reward,
        )?;

        user_bet.claimed = true;

        Ok(())
    }

    pub fn withdraw_fee(ctx: Context<WithdrawFee>) -> Result<()> {
        // Read fields before mutable borrow
        let status = ctx.accounts.prediction.status.clone();
        let fees_withdrawn = ctx.accounts.prediction.fees_withdrawn;
        let total_pool = ctx.accounts.prediction.total_pool;
        let fee_basis_points = ctx.accounts.prediction.fee_basis_points;
        let authority_key = ctx.accounts.prediction.authority;
        let id_bytes = ctx.accounts.prediction.id.to_le_bytes();
        let bump = ctx.accounts.prediction.bump;

        require!(
            status == PredictionStatus::Resolved,
            CustomError::PredictionNotResolved
        );
        require!(!fees_withdrawn, CustomError::FeesAlreadyWithdrawn);

        let fee_amount =
            (total_pool as u128 * fee_basis_points as u128 / 10000) as u64;
        require!(fee_amount > 0, CustomError::NoFeesToWithdraw);

        // PDA signing for vault transfer
        let signer_seeds: &[&[&[u8]]] = &[&[
            b"prediction",
            authority_key.as_ref(),
            &id_bytes,
            &[bump],
        ]];

        // Send full fee to authority (creator/platform)
        // Off-chain backend handles the 40/30/20/10 split distribution
        let cpi_accounts = Transfer {
            from: ctx.accounts.vault.to_account_info(),
            to: ctx.accounts.authority_token_account.to_account_info(),
            authority: ctx.accounts.prediction.to_account_info(),
        };
        let cpi_program = ctx.accounts.token_program.to_account_info();
        token::transfer(
            CpiContext::new_with_signer(cpi_program, cpi_accounts, signer_seeds),
            fee_amount,
        )?;

        ctx.accounts.prediction.fees_withdrawn = true;

        Ok(())
    }
}

#[derive(Accounts)]
#[instruction(id: u64)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    pub token_mint: Account<'info, anchor_spl::token::Mint>,

    #[account(
        init,
        payer = authority,
        space = 8 + 32 + 32 + 32 + 1 + 1 + 1 + 2 + 8 + (8 * 10) + 1 + 8 + 1,
        seeds = [b"prediction", authority.key().as_ref(), &id.to_le_bytes()],
        bump
    )]
    pub prediction: Account<'info, PredictionState>,

    #[account(
        init,
        payer = authority,
        token::mint = token_mint,
        token::authority = prediction,
        seeds = [b"vault", prediction.key().as_ref()],
        bump
    )]
    pub vault: Account<'info, TokenAccount>,

    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct Join<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(
        mut,
        constraint = prediction.status == PredictionStatus::Open @ CustomError::PredictionNotOpen
    )]
    pub prediction: Account<'info, PredictionState>,

    #[account(
        mut,
        seeds = [b"vault", prediction.key().as_ref()],
        bump,
        constraint = vault.mint == prediction.token_mint @ CustomError::MintMismatch
    )]
    pub vault: Account<'info, TokenAccount>,

    #[account(
        mut,
        constraint = user_token_account.mint == prediction.token_mint @ CustomError::MintMismatch
    )]
    pub user_token_account: Account<'info, TokenAccount>,

    #[account(
        init_if_needed,
        payer = user,
        space = 8 + 32 + 32 + 1 + 8 + 1 + 1,
        seeds = [b"bet", prediction.key().as_ref(), user.key().as_ref()],
        bump
    )]
    pub user_bet: Account<'info, UserBet>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Resolve<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        mut,
        has_one = authority
    )]
    pub prediction: Account<'info, PredictionState>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(
        mut,
        seeds = [b"prediction", prediction.authority.as_ref(), &prediction.id.to_le_bytes()],
        bump = prediction.bump
    )]
    pub prediction: Account<'info, PredictionState>,

    #[account(
        mut,
        seeds = [b"vault", prediction.key().as_ref()],
        bump,
        constraint = vault.mint == prediction.token_mint @ CustomError::MintMismatch
    )]
    pub vault: Account<'info, TokenAccount>,

    #[account(
        mut,
        constraint = user_token_account.mint == prediction.token_mint @ CustomError::MintMismatch
    )]
    pub user_token_account: Account<'info, TokenAccount>,

    #[account(
        mut,
        seeds = [b"bet", prediction.key().as_ref(), user.key().as_ref()],
        bump = user_bet.bump,
        has_one = user,
        close = user
    )]
    pub user_bet: Account<'info, UserBet>,

    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct WithdrawFee<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        mut,
        has_one = authority,
        seeds = [b"prediction", prediction.authority.as_ref(), &prediction.id.to_le_bytes()],
        bump = prediction.bump
    )]
    pub prediction: Account<'info, PredictionState>,

    #[account(
        mut,
        seeds = [b"vault", prediction.key().as_ref()],
        bump,
        constraint = vault.mint == prediction.token_mint @ CustomError::MintMismatch
    )]
    pub vault: Account<'info, TokenAccount>,

    #[account(
        mut,
        constraint = authority_token_account.mint == prediction.token_mint @ CustomError::MintMismatch
    )]
    pub authority_token_account: Account<'info, TokenAccount>,

    pub token_program: Program<'info, Token>,
}

#[account]
pub struct PredictionState {
    pub authority: Pubkey,
    pub token_mint: Pubkey,
    pub vault: Pubkey,
    pub status: PredictionStatus,
    pub options_count: u8,
    pub winning_option: u8,
    pub fee_basis_points: u16,
    pub total_pool: u64,
    pub option_totals: [u64; 10],
    pub bump: u8,
    pub id: u64,
    pub fees_withdrawn: bool,
}

#[account]
pub struct UserBet {
    pub user: Pubkey,
    pub prediction: Pubkey,
    pub option_index: u8,
    pub amount: u64,
    pub claimed: bool,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq)]
pub enum PredictionStatus {
    Open,
    Resolved,
    Claimed,
}

#[error_code]
pub enum CustomError {
    #[msg("Prediction is not open")]
    PredictionNotOpen,
    #[msg("Invalid option index")]
    InvalidOption,
    #[msg("Prediction not resolved")]
    PredictionNotResolved,
    #[msg("User did not verify winning option")]
    UserLost,
    #[msg("Already claimed")]
    AlreadyClaimed,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("No bets on winning option")]
    NoWinningBets,
    #[msg("Token mint mismatch")]
    MintMismatch,
    #[msg("Fees already withdrawn")]
    FeesAlreadyWithdrawn,
    #[msg("No fees to withdraw")]
    NoFeesToWithdraw,
}
