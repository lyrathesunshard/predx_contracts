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
const crypto = require("crypto");
const bs58 = require("bs58");

const BACKEND_URL =
  process.env.BACKEND_URL || "https://predx-api-kuctkr5qdq-as.a.run.app";

/**
 * Sign a message with an Ed25519 keypair using Node's built-in crypto.
 * Returns a 64-byte signature as a Buffer.
 */
function ed25519Sign(message, secretKey) {
  // Solana secretKey is 64 bytes: [32-byte private key | 32-byte public key]
  // Node crypto needs PKCS8 DER format for Ed25519
  const pkcs8Prefix = Buffer.from(
    "302e020100300506032b657004220420",
    "hex"
  );
  const privKey = crypto.createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, secretKey.slice(0, 32)]),
    format: "der",
    type: "pkcs8",
  });
  return crypto.sign(null, Buffer.from(message), privKey);
}

describe("E2E: Create and Resolve Prediction", function () {
  this.timeout(120_000); // 2 min timeout for devnet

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
  let vaultPda;
  let userBetPda;
  let jwtToken;
  let createdPredictionId;

  // Use timestamp-based ID to avoid PDA collisions across test runs
  const predictionId = new anchor.BN(Date.now());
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

    // Create SPL token mint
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

    // Mint tokens to user
    await mintTo(
      provider.connection,
      authority.payer,
      mint,
      userTokenAccount,
      authority.publicKey,
      10_000_000
    );

    // Derive PDAs
    [predictionPda] = anchor.web3.PublicKey.findProgramAddressSync(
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

  // --- Backend API Tests ---

  it("Authenticates with backend API via wallet signature", async () => {
    const message = `Login to PredX: ${Date.now()}`;
    const signature = ed25519Sign(message, authority.payer.secretKey);
    const signatureBase58 = bs58.encode(signature);

    const res = await fetch(`${BACKEND_URL}/auth/login/wallet`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        walletAddress: authority.publicKey.toBase58(),
        signature: signatureBase58,
        message,
      }),
    });

    expect(res.status).to.equal(200);
    const body = await res.json();
    expect(body).to.have.property("token");
    expect(body.token).to.be.a("string").and.not.be.empty;
    jwtToken = body.token;
  });

  it("Creates prediction via backend API", async () => {
    const res = await fetch(`${BACKEND_URL}/api/predictions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${jwtToken}`,
      },
      body: JSON.stringify({
        title: `E2E Test Prediction ${predictionId.toNumber()}`,
        description: "Will this E2E test pass?",
        category: "Testing",
        options: ["Yes", "No"],
        currencyMint: "SOL",
      }),
    });

    expect(res.status).to.equal(201);
    const body = await res.json();
    expect(body).to.have.property("id");
    expect(body.title).to.include("E2E Test Prediction");
    expect(body.options).to.have.lengthOf(2);
    createdPredictionId = body.id;
  });

  it("Lists predictions including the new one", async () => {
    const res = await fetch(`${BACKEND_URL}/api/predictions`);
    expect(res.status).to.equal(200);

    const predictions = await res.json();
    expect(predictions).to.be.an("array");
    const found = predictions.find((p) => p.id === createdPredictionId);
    expect(found, "Created prediction should appear in list").to.exist;
  });

  // --- On-Chain Tests ---

  it("Initializes prediction on-chain", async () => {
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

    const prediction = await program.account.predictionState.fetch(
      predictionPda
    );
    expect(prediction.authority.toString()).to.equal(
      authority.publicKey.toString()
    );
    expect(prediction.optionsCount).to.equal(optionsCount);
    expect(prediction.feeBasisPoints).to.equal(feeBasisPoints);
    expect(prediction.totalPool.toNumber()).to.equal(0);
    expect(JSON.stringify(prediction.status)).to.equal(
      JSON.stringify({ open: {} })
    );
  });

  it("User joins with a bet", async () => {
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

    // Verify prediction state
    const prediction = await program.account.predictionState.fetch(
      predictionPda
    );
    expect(prediction.totalPool.toNumber()).to.equal(betAmount.toNumber());
    expect(prediction.optionTotals[0].toNumber()).to.equal(
      betAmount.toNumber()
    );

    // Verify user bet
    const userBet = await program.account.userBet.fetch(userBetPda);
    expect(userBet.optionIndex).to.equal(0);
    expect(userBet.amount.toNumber()).to.equal(betAmount.toNumber());
    expect(userBet.claimed).to.equal(false);

    // Verify tokens moved to vault
    const vaultAccount = await getAccount(provider.connection, vaultPda);
    expect(Number(vaultAccount.amount)).to.equal(betAmount.toNumber());
  });

  it("Authority resolves prediction", async () => {
    await program.methods
      .resolve(0)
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
    expect(prediction.winningOption).to.equal(0);
  });

  it("Winner claims reward", async () => {
    const userAtaBefore = await getAccount(
      provider.connection,
      userTokenAccount
    );
    const balanceBefore = Number(userAtaBefore.amount);

    // Expected: totalPool=1M, fee=5% → distributable=950K, reward=950K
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

    const userAtaAfter = await getAccount(
      provider.connection,
      userTokenAccount
    );
    const balanceAfter = Number(userAtaAfter.amount);
    expect(balanceAfter - balanceBefore).to.equal(expectedReward);

    // Verify vault decreased
    const vaultAccount = await getAccount(provider.connection, vaultPda);
    expect(Number(vaultAccount.amount)).to.equal(
      betAmount.toNumber() - expectedReward
    );
  });
});
