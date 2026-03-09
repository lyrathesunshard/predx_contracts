import { clusterApiUrl, Connection, Keypair, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { createMint, getOrCreateAssociatedTokenAccount, mintTo } from '@solana/spl-token';
import * as fs from 'fs';
import * as path from 'path';

// Usage: ts-node scripts/mint_token.ts
// Ensure you have wallet keypair at ~/.config/solana/id.json or configure below

async function main() {
    // Connect to cluster
    const connection = new Connection(clusterApiUrl('devnet'), 'confirmed');

    // Load Payer (User Wallet)
    // Assuming standard solana config location or env
    // For simplicity, generating a new one and asking for airdrop if needed, 
    // OR reading from ANCHOR_WALLET env if set.

    const walletPath = process.env.ANCHOR_WALLET || process.env.HOME + '/.config/solana/id.json';
    const payer = Keypair.fromSecretKey(
        Buffer.from(JSON.parse(fs.readFileSync(walletPath, 'utf-8')))
    );

    console.log("Payer:", payer.publicKey.toBase58());

    // Create Mint
    const mint = await createMint(
        connection,
        payer,
        payer.publicKey, // Mint Authority
        null, // Freeze Authority
        9 // Decimals
    );

    console.log("Token Mint Created:", mint.toBase58());

    // Create ATA
    const tokenAccount = await getOrCreateAssociatedTokenAccount(
        connection,
        payer,
        mint,
        payer.publicKey
    );

    console.log("Token Account:", tokenAccount.address.toBase58());

    // Mint Tokens (e.g., 1,000,000)
    await mintTo(
        connection,
        payer,
        mint,
        tokenAccount.address,
        payer,
        1_000_000 * 10 ** 9
    );

    console.log("Minted 1,000,000 tokens to payer.");

    // Save info
    fs.writeFileSync('predx-mint.json', JSON.stringify({
        mint: mint.toBase58(),
        owner: payer.publicKey.toBase58()
    }, null, 2));
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
