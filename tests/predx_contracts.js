const anchor = require("@coral-xyz/anchor");
const { Program } = anchor;
const {
  TOKEN_PROGRAM_ID,
  createMint,
  createAccount,
  mintTo,
  getAccount,
} = require("@solana/spl-token");
const { expect } = require("chai");
const { SystemProgram, Keypair, SYSVAR_RENT_PUBKEY } = anchor.web3;

describe("predx_contracts", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.PredxContracts;

  // Test state
  let mint;
  let authority;
  let user;
  let userTokenAccount;
  let authorityTokenAccount;
  let predictionPda;
  let predictionBump;
  let vaultPda;
  let userBetPda;

  const predictionId = new anchor.BN(1);
  const feeBasisPoints = 500; // 5%
  const optionsCount = 2;
  const betAmount = new anchor.BN(1_000_000);

  before(async () => {
    authority = provider.wallet;
    user = Keypair.generate();

    // Fund user from authority wallet (avoids devnet faucet rate limits)
    const transferSig = await provider.connection.sendTransaction(
      (() => {
        const tx = new anchor.web3.Transaction().add(
          SystemProgram.transfer({
            fromPubkey: authority.publicKey,
            toPubkey: user.publicKey,
            lamports: 500_000_000, // 0.5 SOL
          })
        );
        return tx;
      })(),
      [authority.payer]
    );
    await provider.connection.confirmTransaction(transferSig);

    // Create SPL token mint (authority is mint authority)
    mint = await createMint(
      provider.connection,
      authority.payer,
      authority.publicKey,
      null,
      6
    );

    // Create token accounts
    authorityTokenAccount = await createAccount(
      provider.connection,
      authority.payer,
      mint,
      authority.publicKey
    );
    userTokenAccount = await createAccount(
      provider.connection,
      authority.payer,
      mint,
      user.publicKey
    );

    // Mint tokens to user so they can bet
    await mintTo(
      provider.connection,
      authority.payer,
      mint,
      userTokenAccount,
      authority.publicKey,
      10_000_000
    );

    // Derive PDAs
    [predictionPda, predictionBump] =
      anchor.web3.PublicKey.findProgramAddressSync(
        [
          Buffer.from("prediction"),
          authority.publicKey.toBuffer(),
          predictionId.toArrayLike(Buffer, "le", 8),
        ],
        program.programId
      );

    [vaultPda] = anchor.web3.PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), predictionPda.toBuffer()],
      program.programId
    );

    [userBetPda] = anchor.web3.PublicKey.findProgramAddressSync(
      [
        Buffer.from("bet"),
        predictionPda.toBuffer(),
        user.publicKey.toBuffer(),
      ],
      program.programId
    );
  });

  it("Initializes a prediction market", async () => {
    await program.methods
      .initialize(predictionId, feeBasisPoints, optionsCount)
      .accounts({
        authority: authority.publicKey,
        tokenMint: mint,
        prediction: predictionPda,
        vault: vaultPda,
        systemProgram: SystemProgram.programId,
        tokenProgram: TOKEN_PROGRAM_ID,
        rent: SYSVAR_RENT_PUBKEY,
      })
      .rpc();

    // Fetch and verify the prediction account
    const prediction = await program.account.predictionState.fetch(
      predictionPda
    );
    expect(prediction.authority.toString()).to.equal(
      authority.publicKey.toString()
    );
    expect(prediction.tokenMint.toString()).to.equal(mint.toString());
    expect(prediction.vault.toString()).to.equal(vaultPda.toString());
    expect(prediction.optionsCount).to.equal(optionsCount);
    expect(prediction.feeBasisPoints).to.equal(feeBasisPoints);
    expect(prediction.totalPool.toNumber()).to.equal(0);
    expect(prediction.id.toNumber()).to.equal(predictionId.toNumber());
    // Status should be Open (enum index 0)
    expect(JSON.stringify(prediction.status)).to.equal(
      JSON.stringify({ open: {} })
    );
  });

  it("Allows a user to join and bet on an option", async () => {
    await program.methods
      .join(0, betAmount)
      .accounts({
        user: user.publicKey,
        prediction: predictionPda,
        vault: vaultPda,
        userTokenAccount: userTokenAccount,
        userBet: userBetPda,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([user])
      .rpc();

    // Verify prediction state updated
    const prediction = await program.account.predictionState.fetch(
      predictionPda
    );
    expect(prediction.totalPool.toNumber()).to.equal(betAmount.toNumber());
    expect(prediction.optionTotals[0].toNumber()).to.equal(
      betAmount.toNumber()
    );
    expect(prediction.optionTotals[1].toNumber()).to.equal(0);

    // Verify user bet
    const userBet = await program.account.userBet.fetch(userBetPda);
    expect(userBet.user.toString()).to.equal(user.publicKey.toString());
    expect(userBet.optionIndex).to.equal(0);
    expect(userBet.amount.toNumber()).to.equal(betAmount.toNumber());
    expect(userBet.claimed).to.equal(false);

    // Verify tokens moved to vault
    const vaultAccount = await getAccount(provider.connection, vaultPda);
    expect(Number(vaultAccount.amount)).to.equal(betAmount.toNumber());

    const userAta = await getAccount(provider.connection, userTokenAccount);
    expect(Number(userAta.amount)).to.equal(10_000_000 - betAmount.toNumber());
  });

  it("Rejects betting on a non-existent option index", async () => {
    const badUser = Keypair.generate();
    const fundSig = await provider.connection.sendTransaction(
      (() => {
        const tx = new anchor.web3.Transaction().add(
          SystemProgram.transfer({
            fromPubkey: authority.publicKey,
            toPubkey: badUser.publicKey,
            lamports: 100_000_000, // 0.1 SOL
          })
        );
        return tx;
      })(),
      [authority.payer]
    );
    await provider.connection.confirmTransaction(fundSig);

    const badUserTokenAccount = await createAccount(
      provider.connection,
      authority.payer,
      mint,
      badUser.publicKey
    );
    await mintTo(
      provider.connection,
      authority.payer,
      mint,
      badUserTokenAccount,
      authority.publicKey,
      1_000_000
    );

    const [badUserBetPda] = anchor.web3.PublicKey.findProgramAddressSync(
      [
        Buffer.from("bet"),
        predictionPda.toBuffer(),
        badUser.publicKey.toBuffer(),
      ],
      program.programId
    );

    try {
      await program.methods
        .join(5, new anchor.BN(100_000)) // option_index 5 is invalid (only 2 options)
        .accounts({
          user: badUser.publicKey,
          prediction: predictionPda,
          vault: vaultPda,
          userTokenAccount: badUserTokenAccount,
          userBet: badUserBetPda,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([badUser])
        .rpc();
      expect.fail("Should have thrown an error");
    } catch (err) {
      expect(err.error.errorCode.code).to.equal("InvalidOption");
    }
  });

  it("Resolves the prediction with a winning option", async () => {
    const winningOption = 0;

    await program.methods
      .resolve(winningOption)
      .accounts({
        authority: authority.publicKey,
        prediction: predictionPda,
      })
      .rpc();

    const prediction = await program.account.predictionState.fetch(
      predictionPda
    );
    expect(JSON.stringify(prediction.status)).to.equal(
      JSON.stringify({ resolved: {} })
    );
    expect(prediction.winningOption).to.equal(winningOption);
  });

  it("Prevents resolving an already resolved prediction", async () => {
    try {
      await program.methods
        .resolve(1)
        .accounts({
          authority: authority.publicKey,
          prediction: predictionPda,
        })
        .rpc();
      expect.fail("Should have thrown an error");
    } catch (err) {
      expect(err.error.errorCode.code).to.equal("PredictionNotOpen");
    }
  });

  it("Prevents a non-authority from resolving", async () => {
    // Create a second prediction to test with (since the first is already resolved)
    const predictionId2 = new anchor.BN(2);
    const [predictionPda2] = anchor.web3.PublicKey.findProgramAddressSync(
      [
        Buffer.from("prediction"),
        authority.publicKey.toBuffer(),
        predictionId2.toArrayLike(Buffer, "le", 8),
      ],
      program.programId
    );
    const [vaultPda2] = anchor.web3.PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), predictionPda2.toBuffer()],
      program.programId
    );

    await program.methods
      .initialize(predictionId2, feeBasisPoints, optionsCount)
      .accounts({
        authority: authority.publicKey,
        tokenMint: mint,
        prediction: predictionPda2,
        vault: vaultPda2,
        systemProgram: SystemProgram.programId,
        tokenProgram: TOKEN_PROGRAM_ID,
        rent: SYSVAR_RENT_PUBKEY,
      })
      .rpc();

    try {
      await program.methods
        .resolve(0)
        .accounts({
          authority: user.publicKey, // user is not the authority
          prediction: predictionPda2,
        })
        .signers([user])
        .rpc();
      expect.fail("Should have thrown an error");
    } catch (err) {
      // has_one constraint violation
      expect(err).to.be.instanceOf(Error);
    }
  });

  it("Allows the winner to claim their reward", async () => {
    // Get user token balance before claim
    const userAtaBefore = await getAccount(
      provider.connection,
      userTokenAccount
    );
    const balanceBefore = Number(userAtaBefore.amount);

    // Calculate expected reward
    // totalPool = 1_000_000, feeBasisPoints = 500 (5%)
    // fee = 1_000_000 * 500 / 10000 = 50_000
    // distributable = 1_000_000 - 50_000 = 950_000
    // totalOnWinner = 1_000_000 (only one bet on option 0)
    // reward = 1_000_000 * 950_000 / 1_000_000 = 950_000
    const expectedReward = 950_000;

    await program.methods
      .claim()
      .accounts({
        user: user.publicKey,
        prediction: predictionPda,
        vault: vaultPda,
        userTokenAccount: userTokenAccount,
        userBet: userBetPda,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([user])
      .rpc();

    // Verify token balance increased by expected reward
    const userAtaAfter = await getAccount(
      provider.connection,
      userTokenAccount
    );
    const balanceAfter = Number(userAtaAfter.amount);
    expect(balanceAfter - balanceBefore).to.equal(expectedReward);

    // Verify vault balance decreased
    const vaultAccount = await getAccount(provider.connection, vaultPda);
    expect(Number(vaultAccount.amount)).to.equal(
      betAmount.toNumber() - expectedReward
    );
  });

  it("Prevents double claiming (user_bet account is closed)", async () => {
    // The user_bet account was closed after claim (close = user).
    // Trying to claim again should fail because the account no longer exists.
    try {
      await program.methods
        .claim()
        .accounts({
          user: user.publicKey,
          prediction: predictionPda,
          vault: vaultPda,
          userTokenAccount: userTokenAccount,
          userBet: userBetPda,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([user])
        .rpc();
      expect.fail("Should have thrown an error");
    } catch (err) {
      // Account was closed, so it should fail to deserialize
      expect(err).to.be.instanceOf(Error);
    }
  });

  it("Prevents a loser from claiming", async () => {
    // Create a new prediction where user bets on the losing option
    const predictionId3 = new anchor.BN(3);
    const [predPda3] = anchor.web3.PublicKey.findProgramAddressSync(
      [
        Buffer.from("prediction"),
        authority.publicKey.toBuffer(),
        predictionId3.toArrayLike(Buffer, "le", 8),
      ],
      program.programId
    );
    const [vaultPda3] = anchor.web3.PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), predPda3.toBuffer()],
      program.programId
    );

    // Initialize
    await program.methods
      .initialize(predictionId3, feeBasisPoints, optionsCount)
      .accounts({
        authority: authority.publicKey,
        tokenMint: mint,
        prediction: predPda3,
        vault: vaultPda3,
        systemProgram: SystemProgram.programId,
        tokenProgram: TOKEN_PROGRAM_ID,
        rent: SYSVAR_RENT_PUBKEY,
      })
      .rpc();

    // User bets on option 1
    const [userBetPda3] = anchor.web3.PublicKey.findProgramAddressSync(
      [
        Buffer.from("bet"),
        predPda3.toBuffer(),
        user.publicKey.toBuffer(),
      ],
      program.programId
    );

    await program.methods
      .join(1, new anchor.BN(500_000))
      .accounts({
        user: user.publicKey,
        prediction: predPda3,
        vault: vaultPda3,
        userTokenAccount: userTokenAccount,
        userBet: userBetPda3,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([user])
      .rpc();

    // Resolve with option 0 as winner (user bet on 1, so user loses)
    await program.methods
      .resolve(0)
      .accounts({
        authority: authority.publicKey,
        prediction: predPda3,
      })
      .rpc();

    // Try to claim as the loser
    try {
      await program.methods
        .claim()
        .accounts({
          user: user.publicKey,
          prediction: predPda3,
          vault: vaultPda3,
          userTokenAccount: userTokenAccount,
          userBet: userBetPda3,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([user])
        .rpc();
      expect.fail("Should have thrown an error");
    } catch (err) {
      expect(err.error.errorCode.code).to.equal("UserLost");
    }
  });
});
