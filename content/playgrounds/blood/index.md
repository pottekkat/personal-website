---
title: "Blood Playground"
description: "Write and run Blood programs in your browser."
summary: "A playground for the Blood programming language."
date: 2026-12-23T12:00:00+05:30
experimental: true
EnableCodapi: true
CodapiURL: codapi.navendu.me/v1
ShowCodeCopyButtons: false
---

This is a playground for [Blood](https://blood-lang.org/), a new systems language with effects, typed failures and ownership. Each example below runs on a server, so you can edit it and press **Run** to see what changes.

It runs Blood 0.0.20. Blood is young and changes often, so code from newer docs may not compile here. This page is not affiliated with the Blood project.

## Hello

`dbg` prints a value with its line number. `needs { std.sys.Host }` lets `main` use the host system, like standard output.

```rust {title="main.blood"}
// Blood programs start at main. The `needs` clause says what the
// function may touch outside itself: here, the host system.
pub fn main() -> u8 needs { std.sys.Host } {
    let name = "Blood"
    let langs = ["C", "Rust", "Blood"]
    for lang in langs {
        dbg("hello from $lang")
    }
    std.sys.Stdio.write_out(std.bytes.of_str("Hello, $name!\n")) catch { std.sys.IoError { .. } => {} }
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

## Effects

A function lists the services it uses in `needs`. The caller picks the implementation with `provide`, so the same code can run against a real service or a fake one.

```rust {title="main.blood"}
// A service is a capability a function asks for with `needs`.
// The caller decides which implementation (layer) to `provide`.
pub service Greeter default Greeter.Plain { fn greet(name: str) -> str; }
pub layer Greeter.Plain: Greeter { fn greet(name: str) -> str { "hi $name" } }
pub layer Greeter.Loud: Greeter { fn greet(name: str) -> str { "HELLO, $name!" } }

fn welcome(name: str) -> str needs { Greeter } {
    Greeter.greet(name)
}

pub fn main() -> u8 needs { std.sys.Host, Greeter } {
    dbg(welcome("Ada"))
    provide { Greeter.Loud } {
        dbg(welcome("Ada"))
    }
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

## Typed failures

A function that can fail says so with `fails`. Callers must handle the failure with `try`/`catch`, give a default with `??`, or pass it on with `?`.

```rust {title="main.blood"}
// Failures are typed and part of the signature: `fails { TooBig }`.
// The compiler makes every caller handle or pass them on.
@derive(Copy) struct TooBig { n: u64 }

fn checked(n: u64) -> u64 fails { TooBig } {
    if n > 100 { fail TooBig { n } } else { n }
}

pub fn main() -> u8 needs { std.sys.Host } {
    for n in [7u64, 250] {
        let v = try { checked(n)? } catch { TooBig { n } => { dbg("too big: $n"); 100 } }
        dbg(v)
    }
    // `??` supplies a default when the call fails.
    dbg(checked(1000) ?? 0)
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

## Ownership

Parameters are read-only borrows unless marked `mut` or `move`. The compiler checks this without lifetime annotations.

```rust {title="main.blood"}
// Parameters are read borrows by default. `mut` borrows exclusively,
// `move` hands over ownership. No lifetimes to write.
fn total(xs: Vec<u64>) -> u64 {
    let sum: u64 = 0
    for x in xs { sum = sum + x }
    sum
}

fn add(mut xs: Vec<u64>, x: u64) { xs.push(x) }

fn consume(move xs: Vec<u64>) -> u64 { xs.len() }

pub fn main() -> u8 needs { std.sys.Host } {
    let xs: Vec<u64> = [1, 2, 3]
    add(mut xs, 4)
    dbg(total(xs))
    dbg(consume(move xs))
    // Using xs here would be a compile error: it was moved.
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

## A compile error

This one is wrong on purpose. Run it to see the error, then fix it by passing `xs.clone()` instead of `move xs`.

```rust {title="main.blood"}
// This program does not compile. Read the error, then fix it.
fn consume(move xs: Vec<u64>) -> u64 { xs.len() }

pub fn main() -> u8 needs { std.sys.Host } {
    let xs: Vec<u64> = [1, 2, 3]
    dbg(consume(move xs))
    dbg(xs.len())
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

Programs run with no network access and are stopped after 8 seconds. To learn more, read the [Blood guide](https://github.com/anomalyco/blood/tree/v0.0.20/docs/guide).
