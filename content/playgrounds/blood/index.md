---
title: "Blood Playground"
description: "Explore Blood's checks and tests through editable examples, and see how they help you review code written by agents."
summary: "A playground for the Blood programming language."
date: 2026-12-23T12:00:00+05:30
experimental: true
EnableCodapi: true
CodapiURL: codapi.navendu.me/v1
ShowCodeCopyButtons: false
---

[Blood](https://github.com/anomalyco/blood/blob/v0.0.26/README.md) is a general-purpose programming language that compiles to native code and WebAssembly. If, like me, you mostly write Go, this playground will help you read the Blood code your agents produce.

The workflow is familiar: an agent writes code, runs the checks, reads what comes back, and fixes it. Then you review the result. Blood lets you put rules about what the program can do directly into its types and tests. We'll try a few of those rules and deliberately break them.

The examples come from [Blood's homepage](https://blood-lang.org/), adjusted to run as single files. Click "Run" below any example. You can edit them all.

> [!NOTE]
> Blood is early pre-alpha and will change a lot. This playground runs Blood 0.0.26 and isn't affiliated with the project. Blood uses an ownership checker to keep memory use safe without a garbage collector. That checker still has [known gaps](https://github.com/anomalyco/blood/blob/v0.0.26/.github/SECURITY.md).

## See What a Function Can Access

A function that saves a note needs access to files. If it also reads the clock, you want to know that when you review it. You also want to test it without writing files to your actual disk.

Blood calls these outside dependencies services. [`needs`](https://github.com/anomalyco/blood/blob/v0.0.26/docs/guide/effects.md) lists the services a function uses. `provide` chooses their implementations, so a test can supply a file system kept in memory and a clock that always returns zero.

```rust {title="main_tests.blood"}
fn save_note(path: str, body: [u8]) -> u64
    needs { std.sys.Fs, std.sys.Clock }
    fails { std.sys.IoError } {
    let ts = std.sys.Clock.now()
    // Pass a write error to the caller.
    std.sys.Fs.write_atomic(path, body)?
    // The last expression is the return value: the timestamp.
    ts
}

test "save a note" {
    provide { std.sys.MemFs, std.sys.Clock.Fixed } {
        assert save_note("/a.txt", b"hi")? == 0
    }
}
```

{{< codapi sandbox="blood" command="test" editor="basic" >}}

The test passes. The note stays in memory, and the timestamp is zero because we supplied the fixed clock.

Try removing `, std.sys.Clock` from `needs`.

The compiler refuses the clock call: “this call needs `std.sys.Clock`, which the enclosing definition does not hold”. It points to the line and suggests adding the missing requirement. Before accepting that fix from an agent, check whether the function should have access to the clock.

Saving can also fail partway through. We can give the same function a simulated disk and check whether a failed save leaves the old note intact. This example includes `save_note` again so you can run it independently.

```rust {title="main_tests.blood"}
fn save_note(path: str, body: [u8]) -> u64
    needs { std.sys.Fs, std.sys.Clock }
    fails { std.sys.IoError } {
    let ts = std.sys.Clock.now()
    std.sys.Fs.write_atomic(path, body)?
    ts
}

test "a failed save keeps the original note" {
    provide {
        std.sim.SimDisk, std.sys.SimFs,
        std.sys.Clock.Fixed
    } {
        std.sys.Fs.write("/note", b"first")?
        // Make the second disk operation fail.
        std.sim.Disk.faults(.{ eio_at: 2, space: 0 })
        // Capture the result; .Err below means the save failed.
        let saved = try save_note("/note", b"second")
        assert saved is .Err
        assert std.sys.Fs.read_text("/note")? == "first"
    }
}
```

{{< codapi sandbox="blood" command="test" editor="basic" >}}

The test passes: the save failed, and the file still contains `"first"`.

Change `eio_at: 2` to `eio_at: 0` to disable that failure.

Now the test fails at `assert saved is .Err`, because saving succeeded. The test checks that we actually exercised the failure we intended.

## Find a Sequence That Breaks Your Rule

A vault should keep its money once it is locked. A test with one deposit and one withdrawal can easily miss a bug that depends on the order of operations.

A property test states a rule and checks it with generated inputs. Here, Blood generates sequences of deposits, withdrawals and locks. `match` handles each action, like a switch.

```rust {title="main_tests.blood"}
@derive(Copy) // Copied on assignment, like a Go struct.
struct Vault { balance: u64, locked: bool }

// Make actions copyable and let the test generate them.
@derive(Copy, std.Draw)
enum Action { Deposit(u8), Withdraw(u8), Lock }

// mut lets this function update the caller's vault.
fn apply(mut v: Vault, action: Action) {
    match action {
        .Deposit(n) => {
            if !v.locked { v.balance += n.to_u64() }
        }
        .Withdraw(n) => {
            let n = n.to_u64()
            if v.balance >= n { v.balance -= n }
        }
        .Lock => { v.locked = true }
    }
}

test "a locked balance never decreases" (
    seed: u64,
    mut random: std.Tape // Repeatable random choices supplied by the test runner.
) {
    let v = Vault { balance: 0, locked: false }
    for _ in 0..random.pick(10) { // Choose how many actions to try.
        let before = v
        apply(mut v, random.draw<Action>())
        if !before.locked { continue }
        assert v.balance >= before.balance
    }
}
```

{{< codapi sandbox="blood" command="test" editor="basic" >}}

The sixth case fails: `assertion_failed: 81 < 104`. Money left a locked vault. The withdrawal checks the balance but doesn't check the lock.

After Blood finds a failing input, it looks for a smaller one that still fails. The `original:` and `reduced:` lines contain encoded test inputs you don't need to read. The `rerun: blood test --replay ...` command lets an agent replay that failure while it works on the fix.

Change `if v.balance >= n` to `if !v.locked && v.balance >= n`.

The test passes. The rule still needs your review: it says a locked balance must never decrease. It doesn't say whether a deposit should be allowed after locking.

## Require Valid Inputs

If a function needs a month between 1 and 12, every caller has to respect that range. Blood can make the range part of the argument's type, including when the number comes from user input.

`where` limits `Month` to that range. `Month.check` validates an input number while the program runs. Here, strings stand in for user input.

```rust {title="main.blood"}
type Month = u8 where self >= 1 && self <= 12

fn quarter(m: Month) -> str {
    match m {
        1 | 2 | 3 => "Q1"
        4 | 5 | 6 => "Q2"
        7 | 8 | 9 => "Q3"
        10 | 11 | 12 => "Q4"
    }
}

pub fn main() -> u8 {
    for text in ["12", "13"] {
        // Parse the number, using 0 if parsing fails.
        let n = (std.num.parse_u64(text) ?? 0).to_u8()
        // .Some(m) holds a valid month; otherwise take the else branch.
        if Month.check(n) is .Some(m) {
            dbg(quarter(m)) // Print the quarter.
        } else {
            dbg("not a month")
        }
    }
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

It prints `Q4`, then `not a month`. Only the validated value reaches `quarter`.

Replace the entire `if Month.check(n) ... else ...` block with `dbg(quarter(n))`.

Blood refuses to run it: “the checker cannot prove this value is in 1..=12 on this path”. The error lists ways to validate the number, including the `Month.check` we removed.

## Wait for a Successful Response

When you request the same file from several regions, the fastest response might be an error. You probably want to wait for a region that has the file.

`race_ok` takes the first successful result. The `Tasks.Deterministic` implementation simulates time in this test, so we don't have to wait for the sleeps. `Down` is our error for a failed region.

```rust {title="main_tests.blood"}
enum Region { East, Eu, West, Asia }

struct Down { at: Region }

fn fetch(at: Region) -> str
    needs { std.tasks.Tasks }
    fails { Down, std.tasks.Cancelled } {
    match at {
        .East => {
            std.tasks.sleep(std.time.millis(10))?
            fail Down { at: .East }
        }
        .Eu => {
            std.tasks.sleep(std.time.millis(28))?
            "eu" // This branch's value becomes fetch's return value.
        }
        .West => {
            std.tasks.sleep(std.time.millis(40))?
            "west"
        }
        .Asia => {
            std.tasks.sleep(std.time.millis(60))?
            "asia"
        }
    }
}

test "first healthy region wins" {
    provide { std.tasks.Tasks.Deterministic } {
        let hit = race_ok {
            fetch(.East)?, // ? makes a fetch error a failed race entry.
            fetch(.Eu)?,
            fetch(.West)?,
            fetch(.Asia)?,
        }
        assert hit == "eu"
    }
}
```

{{< codapi sandbox="blood" command="test" editor="basic" >}}

The test passes. East fails at 10 simulated milliseconds, then Eu succeeds at 28. These functions stand in for requests without contacting any servers. What would happen if we accepted the first result, even an error?

Replace `race_ok` with `race`.

The test fails with `Down`. `race` accepts East's error before Eu has a chance to answer.

Both forms cancel the remaining tasks and wait for them to finish before returning. This is [structured concurrency](https://github.com/anomalyco/blood/blob/v0.0.26/docs/guide/concurrency.md): tasks stay within the block that owns them.

## Check Changes Without Starting Over

An agent may run checks after every small edit. As the project grows, the wait between edits matters.

When only a function's body changes, Blood reuses the type checks for functions that call it. Change its signature and direct callers are checked again. In both cases, tests whose results might have changed rerun.

The [project reports](https://github.com/anomalyco/blood/blob/v0.0.26/README.md) about 0.2 seconds to check a one-line change to a compiler function in its own 3.6 million lines. This sandbox starts clean each time, so it can't demonstrate that reuse.

Blood has an [agent skill](https://github.com/anomalyco/blood/blob/v0.0.26/skills/blood/SKILL.md), a file of instructions for coding agents. It tells the agent to run `blood test` after edits, then `blood check` and `blood lint` before finishing.

To try Blood locally, paste the README's prompt into your agent:

> Set up Blood from https://github.com/anomalyco/blood and read its skill.

Once it's installed, `blood guide language` explains the syntax. You can also explore the [native UI library](https://github.com/anomalyco/blood/blob/v0.0.26/docs/guide/ui.md), which can't run here.

Programs here run without network access and are stopped after 12 seconds.

This playground is powered by [Codapi](https://github.com/nalgeon/codapi/). A huge thank you to its creator, [Anton Zhiyanov](https://github.com/nalgeon).
