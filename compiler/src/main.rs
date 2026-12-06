use std::{collections::BTreeMap, env, fs, io::{self, Write}};
const PROVIDERS: [&str; 8] = ["openrouter","vercel","cloudflare","bedrock","mistral","requesty","openai","anthropic"];
const MAX_I64: u64 = i64::MAX as u64;

fn key(s: &str) -> bool {
    !s.is_empty() && s.len() <= 120 && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:/@-".contains(&b))
}

fn whole(s: &str, max: u64) -> Result<u64, String> {
    if s.is_empty() || s.len() > 19 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("invalid unsigned integer: {s}"));
    }
    s.parse::<u64>().ok().filter(|n| *n <= max).ok_or_else(|| format!("integer out of range: {s}"))
}

// Exact, fixed-precision decimal USD: no floats, expressions, or implicit rounding.
fn usd(s: &str) -> Result<u64,String> {
    if s.len() > 22 { return Err("USD amount too long".into()); }
    let (a,b) = s.split_once('.').unwrap_or((s,""));
    if b.len() > 9 || (s.contains('.') && b.is_empty()) || !b.bytes().all(|x| x.is_ascii_digit()) {
        return Err(format!("expected USD with at most nine decimal places: {s}"));
    }
    let base = whole(a,MAX_I64)?.checked_mul(1_000_000_000).ok_or("USD overflow")?;
    let fraction = if b.is_empty() {0} else {whole(b,999_999_999)? * 10_u64.pow(9-b.len() as u32)};
    base.checked_add(fraction).filter(|n| *n <= MAX_I64).ok_or("USD overflow".into())
}

fn compile(source: &str) -> Result<String,String> {
    if source.len() > 1024*1024 { return Err("policy exceeds 1 MiB".into()); }
    let mut version = false;
    let mut rules = BTreeMap::<String,String>::new();
    for (i,line) in source.lines().enumerate() {
        let line_no = i+1;
        let tokens: Vec<_> = line.split('#').next().unwrap_or("").split_ascii_whitespace().collect();
        if tokens.is_empty() { continue; }
        let err = |e: &str| format!("line {line_no}: {e}");
        if !version {
            if tokens != ["policy","1"] { return Err(err("first directive must be policy 1")); }
            version = true;
            continue;
        }
        let parsed = (|| -> Result<_,String> {
            let ["route",name,provider,scope,model,n_in,n_out,mode,rest @ ..] = tokens.as_slice() else {
                return Err("expected route NAME PROVIDER SCOPE MODEL MAX_IN MAX_OUT MODE ...".into());
            };
            if ![name,scope,model].iter().all(|s| key(s)) { return Err("invalid route, scope or model identifier".into()); }
            if !PROVIDERS.contains(provider) { return Err("unknown provider".into()); }
            let n_in = whole(n_in,10_000_000)?;
            let n_out = whole(n_out,10_000_000)?;
            if n_in == 0 || n_out == 0 { return Err("token limits must be positive".into()); }
            let base = format!("{{\"name\":\"{name}\",\"provider\":\"{provider}\",\"scope\":\"{scope}\",\"model\":\"{model}\",\"maxInputTokens\":{n_in},\"maxOutputTokens\":{n_out}");
            let body = match (*mode,rest) {
                ("reported",[max]) if ["openrouter","requesty","vercel","cloudflare"].contains(provider) => {
                    let max=usd(max)?;
                    if max==0 { return Err("reported mode needs a positive maximum USD hold".into()); }
                    format!("{base},\"mode\":\"reported\",\"maxProviderUnits\":\"{max}\"}}")
                },
                ("tokens",[input,output,read,write]) if ["bedrock","mistral","openai","anthropic"].contains(provider) => {
                    let [a,b,c,d] = [usd(input)?,usd(output)?,usd(read)?,usd(write)?];
                    if ["mistral","openai"].contains(provider) && d != 0 { return Err("this provider does not expose token cache writes in this adapter".into()); }
                    let bound = (u128::from(a.max(c).max(d)) * u128::from(n_in) + u128::from(b) * u128::from(n_out)).div_ceil(1_000_000);
                    if bound == 0 || bound > u128::from(MAX_I64) { return Err("token pricing yields an invalid hold".into()); }
                    format!("{base},\"mode\":\"tokens\",\"maxProviderUnits\":\"{bound}\",\"rates\":[\"{a}\",\"{b}\",\"{c}\",\"{d}\"]}}")
                },
                _ => return Err("mode/provider mismatch or wrong number of price arguments".into()),
            };
            Ok((name.to_string(),body))
        })().map_err(|e|err(&e))?;
        if rules.insert(parsed.0,parsed.1).is_some() { return Err(err("duplicate route")); }
        if rules.len() > 4096 {return Err(err("too many routes"));}
    }
    if rules.is_empty() {return Err("policy has no routes".into());}
    Ok(format!("{{\"version\":1,\"routes\":[{}]}}\n",rules.into_values().collect::<Vec<_>>().join(",")))
}

fn run() -> Result<(),String> {
    let mut args=env::args_os().skip(1);
    let path = args.next().ok_or("usage: nuratix-policyc INPUT.policy")?;
    if args.next().is_some() {return Err("usage: nuratix-policyc INPUT.policy".into());}
    if fs::metadata(&path).map_err(|e|e.to_string())?.len()>1024*1024 {return Err("policy exceeds 1 MiB".into());}
    let source=fs::read_to_string(path).map_err(|e|e.to_string())?;
    io::stdout().write_all(compile(&source)?.as_bytes()).map_err(|e|e.to_string())
}

fn main() {
    if let Err(e)=run() {eprintln!("{e}");std::process::exit(1);}
}

#[cfg(test)]
mod tests {
    use super::*;
    const R: &str = "route sample bedrock aws.test model-x 1000 250 tokens 1 2 0.1 1.5";
    #[test] fn exact_decimal() {assert_eq!(usd("0.000000001").unwrap(),1);assert!(usd("0.0000000001").is_err());assert!(usd("1e-9").is_err());}
    #[test] fn computes_bound() {assert!(compile(&format!("policy 1\n{R}")).unwrap().contains("\"maxProviderUnits\":\"2000000\""));}
    #[test] fn duplicate_and_wrong_mode_fail() {assert!(compile(&format!("policy 1\n{R}\n{R}")).unwrap_err().contains("duplicate"));assert!(compile("policy 1\nroute a bedrock test model 1 1 reported 1").is_err());}
    #[test] fn deterministic() {let b="route b openrouter key model 1000 200 reported 0.03";assert_eq!(compile(&format!("policy 1\n{b}\n{R}")),compile(&format!("# hello\npolicy 1\n{R}\n{b}")));}
}
