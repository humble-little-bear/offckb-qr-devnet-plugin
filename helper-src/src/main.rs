// Trial helper for the CKB quantum-resistant lock (SLH-DSA-SHA2-128s, FIPS 205).
// Secret key is only ever written to / read from a chmod-600 file; never printed.
use std::{env, fs, io::Write, os::unix::fs::OpenOptionsExt};
use ckb_fips205_utils::{Hasher, ckb_tx_message_all_from_mock_tx::{generate_ckb_tx_message_all, ScriptOrIndex}};
use fips205::slh_dsa_sha2_128s;
use fips205::traits::{SerDes, Signer, Verifier};

const ARGS_PREFIX: [u8; 5] = [0x80, 0x01, 0x01, 0x01, 0x62]; // sphincs-sha2-128s script-args prefix
const WITNESS_PREFIX: [u8; 5] = [0x80, 0x01, 0x01, 0x01, 0x63]; // sphincs-sha2-128s witness prefix

fn hex(b: &[u8]) -> String { format!("0x{}", hex::encode(b)) }
fn unhex(s: &str) -> Vec<u8> { hex::decode(s.trim().trim_start_matches("0x")).expect("hex") }

fn lock_args(pk: &[u8]) -> [u8; 32] {
    let mut h = blake2b_simd::Params::new().hash_length(32).personal(b"ckb-sphincs+-sct").to_state();
    h.update(&ARGS_PREFIX);
    h.update(pk);
    let mut out = [0u8; 32];
    out.copy_from_slice(h.finalize().as_bytes());
    out
}

fn load_sk(path: &str) -> slh_dsa_sha2_128s::PrivateKey {
    let b = fs::read(path).expect("read sk");
    let arr: [u8; slh_dsa_sha2_128s::SK_LEN] = b.try_into().expect("sk len");
    slh_dsa_sha2_128s::PrivateKey::try_from_bytes(&arr).expect("sk parse")
}

fn main() {
    let a: Vec<String> = env::args().collect();
    match a.get(1).map(|s| s.as_str()) {
        Some("keygen") => {
            let (pk, sk) = slh_dsa_sha2_128s::try_keygen().expect("keygen");
            let mut f = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&a[2]).expect("create sk file");
            f.write_all(&sk.clone().into_bytes()).unwrap();
            let pkb = pk.into_bytes();
            println!("param_set: sphincs-sha2-128s");
            println!("pubkey({} bytes): {}", pkb.len(), hex(&pkb));
            println!("args_prefix: {}", hex(&ARGS_PREFIX));
            println!("witness_prefix: {}", hex(&WITNESS_PREFIX));
            println!("lock_args: {}", hex(&lock_args(&pkb)));
        }
        Some("info") => {
            let sk = load_sk(&a[2]);
            let pkb = sk.get_public_key().into_bytes();
            println!("pubkey({} bytes): {}", pkb.len(), hex(&pkb));
            println!("lock_args: {}", hex(&lock_args(&pkb)));
        }
        Some("sign-msg") => {
            // sign a 32-byte message; output signature hex and verify locally
            let sk = load_sk(&a[2]);
            let msg = unhex(&a[3]);
            let sig = sk.try_sign(&msg, &[], true).expect("sign");
            let ok = sk.get_public_key().verify(&msg, &sig, &[]);
            eprintln!("local verify: {}", ok);
            println!("{}", hex(&sig));
        }
        Some("sign-tx") => sign_tx(&a[2], &a[3], &a[4], &a[5]),
        _ => eprintln!("usage: qr-helper keygen <sk-file> | info <sk-file> | sign-msg <sk-file> <msg-hex> | sign-tx <sk-file> <unsigned-tx.json> <input0.json> <signed-tx.json>"),
    }
}

use ckb_gen_types::{packed, prelude::*};

// Signs a tx spending a single-sig SPHINCS+ (sha2-128s) locked cell at input 0.
// Uses upstream ckb-fips205-utils to compute the CKB_TX_MESSAGE_ALL signing message.
fn sign_tx(sk_path: &str, tx_path: &str, input_path: &str, out_path: &str) {
    let sk = load_sk(sk_path);
    let pk_bytes = sk.get_public_key().into_bytes().to_vec();

    let tx_json: ckb_jsonrpc_types::Transaction = serde_json::from_str(&fs::read_to_string(tx_path).unwrap()).expect("tx json");
    let tx: packed::Transaction = tx_json.into();

    let in0: serde_json::Value = serde_json::from_str(&fs::read_to_string(input_path).unwrap()).expect("input json");
    let in0_output: ckb_jsonrpc_types::CellOutput = serde_json::from_value(in0["output"].clone()).expect("output");
    let in0_data: ckb_jsonrpc_types::JsonBytes = serde_json::from_value(in0["data"].clone()).expect("data");
    let in0 = (in0_output, in0_data);
    let in_output: packed::CellOutput = in0.0.into();
    let in_data: packed::Bytes = in0.1.into();
    let inputs = vec![(in_output, in_data.raw_data())];

    let mut hasher = Hasher::message_hasher();
    generate_ckb_tx_message_all(&tx, &inputs, ScriptOrIndex::Index(0), &mut hasher).expect("message all");
    let message = hasher.hash();
    println!("signing message (CKB_TX_MESSAGE_ALL): {}", hex(&message));

    let sig = sk.try_sign(&message, &[], true).expect("sign");
    println!("local verify: {}", sk.get_public_key().verify(&message, &sig, &[]));
    println!("signature length: {}", sig.len());

    let mut lock_field = Vec::new();
    lock_field.extend_from_slice(&WITNESS_PREFIX);
    lock_field.extend_from_slice(&pk_bytes);
    lock_field.extend_from_slice(&sig);

    let mut witnesses: Vec<packed::Bytes> = tx.witnesses().into_iter().collect();
    let wa = packed::WitnessArgs::from_slice(&witnesses[0].raw_data()).expect("witness args");
    let old_len = wa.lock().to_opt().map(|b| b.raw_data().len()).unwrap_or(0);
    println!("placeholder lock field length: {}, new lock field length: {}", old_len, lock_field.len());
    assert_eq!(old_len, lock_field.len(), "placeholder size must equal signed size");
    let new_wa = wa.as_builder().lock(Some(ckb_gen_types::bytes::Bytes::from(lock_field)).pack()).build();
    witnesses[0] = new_wa.as_bytes().pack();
    let signed = tx.as_builder().witnesses(packed::BytesVec::new_builder().set(witnesses).build()).build();
    println!("tx hash: {}", hex(signed.calc_tx_hash().as_slice()));

    let out_json: ckb_jsonrpc_types::Transaction = signed.into();
    fs::write(out_path, serde_json::to_string_pretty(&out_json).unwrap()).unwrap();
}
