---
title: "Blood Playground"
description: "An interactive introduction to Blood, a new systems programming language."
summary: "A playground for the Blood programming language."
date: 2026-12-23T12:00:00+05:30
experimental: true
EnableCodapi: true
CodapiURL: codapi.navendu.me/v1
ShowCodeCopyButtons: false
---

If you have ever piped the output of a command to `head`, you might also have tested how well the program handles a broken pipe. By the time `head` reads the few lines you asked for and exits, the program could still have a few thousand lines to write.

I mostly write Go. If I wanted to test how my program handles this, I could pass it an `io.Writer` whose `Write` method returns a broken pipe error.

[Blood](https://blood-lang.org/) is a new systems programming language that compiles to native code and WebAssembly.

In Blood, I can replace standard I/O for a single function call without having to pass a writer through half a dozen functions. Standard I/O is a service and a function that needs it has to say so in its signature.

I don't think we are going to write much Blood by hand. Our coding agents will do most of the writing. So I'll skip the syntax lessons and show you what Blood can check for us when we are going through all that code.

> [!NOTE]
> Blood is in [early pre-alpha](https://github.com/anomalyco/blood/blob/v0.0.20/README.md) and will change a lot. This playground runs Blood 0.0.20, so code from newer docs might not work here. It is also not affiliated with the Blood project.

## Replacing a Service to Test a Failure

Say you are building a CLI to show the release notes of an app. I've hardcoded the release notes (a perfectly reasonable thing to do if you go through the release notes of most apps on your phone).

I don't have to go looking for calls to `write_out` to know if `print_notes` uses standard I/O. It's right there in [`needs`](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/effects.md#signatures). The `?` is to pass the I/O error listed in `fails` on to the caller.

Blood's standard library even comes with a [broken pipe](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/testing.md#test-layers). Click "Run" to see what happens when we [`provide`](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/effects.md#services-and-provide) it in place of the default `Stdio` for just the second call.

```rust {title="main.blood"}
fn print_notes() needs { std.sys.Stdio } fails { std.sys.IoError } {
    std.sys.Stdio.write_out("Bug fixes and performance improvements.\n")?
}

pub fn main() needs { std.sys.Stdio } fails { std.sys.IoError } {
    print_notes()?

    provide { std.sys.Stdio.BrokenPipe } {
        print_notes()?
    }
}
```

{{< codapi sandbox="blood" editor="basic" >}}

The program compiled fine. The `blood failure` is the I/O error we passed all the way up through `main`.

Make the following changes in order and click "Run" after each change.

1. Remove `needs { std.sys.Stdio }` from `main` alone. You get a compilation error on the _first_ call to `print_notes`. Although `main` doesn't write anything directly, it has to supply `Stdio` to `print_notes`.
2. Delete that call as well. We have already supplied `Stdio` for the second call, so we are back to the broken pipe.
3. Remove the `?` from the remaining call. Even with `IoError` listed in `fails`, we have to [handle the error or pass it on](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/effects.md#failures---trycatch) here for the program to compile.

## Catching a File Descriptor Leak with Linear Types

I've used an in-memory file system (`MemFs`) to test if our CLI saves a copy of the release notes.

Before you click "Run", can you figure out how we could leak a file descriptor here?

```rust {title="main_tests.blood"}
fn save(notes: str) needs { std.sys.Fs } fails { std.sys.IoError } {
    let file = std.sys.Fs.open("notes.txt", std.sys.OpenHow.Truncate)?
    std.sys.Fs.write_all(file, notes)?
    std.sys.Fs.close_quiet(move file)
}

test "cache the release notes" {
    provide { std.sys.MemFs } {
        save("Fixed a bug.")?
        assert std.sys.Fs.read_text("notes.txt")? == "Fixed a bug."
    }
}
```

{{< codapi sandbox="blood" command="test" editor="basic" >}}

The `main_tests.blood` examples run `blood test`.

The compiler caught the bug before we even ran the test. I didn't have to figure out how to get `MemFs` to fail a write.

If `write_all` fails, we return from `save` (the `?` again) before we close the file. You can let a string go out of scope and forget about it. A file descriptor is [linear](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/ownership.md#linear-types) and we have to give up ownership of it exactly once, even when we return early. `move file` hands it over to `close_quiet`.

Move the call to `close_quiet` just above `write_all` and prefix it with `defer`, i.e., `defer std.sys.Fs.close_quiet(move file)`. Run the test again.

The test passes. We can still use `file` in `write_all` because `move file` is also deferred until we leave `save`.

Blood [checks ownership at compile time](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/ownership.md) and doesn't have a garbage collector. There are still some [known issues with the ownership checker](https://github.com/anomalyco/blood/blob/v0.0.20/.github/SECURITY.md#what-blood-does-and-doesnt-protect).

## Racing Requests with Structured Concurrency

To avoid recompiling our CLI for every release, let's fetch the release notes from a server and, while we are at it, a mirror. We can send both requests simultaneously and cancel the slower one.

I've simulated both requests using `sleep` (the playground doesn't have network access) and used [`Tasks.Deterministic`](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/concurrency.md) as the scheduler to run the tasks in a predictable order.

```rust {title="main.blood"}
struct Offline { server: str }

fn primary() -> str needs { std.tasks.Tasks } fails { std.tasks.Cancelled, Offline } {
    std.tasks.sleep(std.time.millis(10))?
    fail Offline { server: "primary" }
}

fn mirror() -> str needs { std.tasks.Tasks } fails { std.tasks.Cancelled } {
    errdefer { dbg("Cancelled the request to the mirror") }
    std.tasks.sleep(std.time.millis(200))?
    "Fixed another bug."
}

pub fn main() -> u8 fails { Offline, std.tasks.Cancelled } {
    provide { std.tasks.Tasks.Deterministic } {
        let notes = race { primary()?, mirror()? }
        dbg(notes)
    }
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

The primary server was much faster at failing than the mirror was at responding.

But notice how the cancellation message shows up _before_ the error. [`race`](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/concurrency.md#scoped-tasks) takes the first response (an error also counts), cancels the other request and waits for it to finish cleaning up.

The [`errdefer`](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/effects.md#defer-and-errdefer) block runs only if `mirror` fails (here the cancellation interrupts `sleep` with a `Cancelled` error).

Try changing `race` to `race_ok` to wait for the first _successful_ response.

We get the release notes from the mirror. Now remove `Offline,` from `main`'s `fails` list.

It won't compile. The signature of `mirror` says it can also fail (with `Cancelled`), so the compiler can't rule out both requests failing. In that case, `race_ok` returns the first error, which could be `Offline`.

> [!TIP]
> [`dbg`](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/testing.md#tests-and-assertions) lets you print values for debugging without adding `std.sys.Stdio` to `needs`.

## Setting a Budget for Heap Allocations

Let's see if we can find the length of the first line of our release notes without allocating any memory on the heap. I've given the private helper `check` a [budget](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/perf.md#budgets-and-overflow) of zero heap allocations.

Run this once. Then change the issue number from `#9` to `#10` and run it again.

```rust {title="main.blood"}
fn first_line(text: str) -> str {
    let at: u64 = 0
    let end = std.bytes.next_line(text, mut at)
    text[..end]
}

@budget(max_heap_allocs: 0)
priv fn check(text: str) -> u64 {
    first_line(text).len()
}

pub fn main() -> u8 {
    dbg(check("Fix the bug in issue #9\nDetails here."))
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

Returning `text[..end]` as a `str` makes a copy of the first line. `Fix the bug in issue #9` is exactly [23 bytes](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/bytes.md#ownership-and-copies), the most a `str` can store within itself.

The extra digit in `#10` puts us over this limit, so we get a [runtime trap](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/traps.md#runtime-traps) when `first_line` tries to allocate memory on the heap.

But we are going to throw away this copy as soon as we get its length.

Leave `#10` as it is and change `-> str` to `-> view str` in `first_line` to borrow the first line. We are within our budget now.

## How Property Tests Shrink a Failing Input

Let's use the first line as a preview. We have all of 10 columns, so we'll truncate longer lines and append `...`.

I could write a test for `Fixed`, another one for `Fixed a` and so on. Or I could get Blood to try a bunch of different inputs and just check if the preview fits in 10 columns each time.

For this [property test](https://github.com/anomalyco/blood/blob/v0.0.20/README.md#find-a-pagination-error), `random.pick` decides where to cut the sentence (Blood uses `seed` to set up `random` for us). I'll stick to printable ASCII so each byte takes up a column.

```rust {title="main_tests.blood"}
fn preview(line: view str) -> str {
    if line.len() <= 10 { line.to_owned() }
    else { "${line[..10]}..." }
}

test "the preview fits in 10 columns" (seed: u64, mut random: std.Tape) {
    let notes = "Fixed a bug in the previous bug fix."
    let n = random.pick(notes.len())
    assert preview(notes[..n]).len() <= 10
}
```

{{< codapi sandbox="blood" command="test" editor="basic" >}}

Once the test fails, Blood tries to find a smaller input that fails the same test. Compare the last number on the `original:` and `reduced:` lines. The first 11 characters are enough to reproduce the bug.

We have managed to shorten `Fixed a bug` to `Fixed a bu...`.

Change `line[..10]` to `line[..7]` to make room for the dots and run the test again. It passes for all the [default seeds](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/testing.md#tests-and-assertions).

## Checking the Width with a Refined Type

We could make the width configurable as long as we have at least three columns for the dots. Subtracting 3 from, say, 2 would [trap at runtime](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/traps.md#runtime-traps) as we are using unsigned integers.

I can specify this minimum width in the signature of `preview` itself using a [refined type](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/language.md#types--ownership).

In `main`, `?? 80` defaults to 80 if parsing fails.

```rust {title="main.blood"}
type Width = u64 where self >= 3

fn preview(line: view str, width: Width) -> str {
    if line.len() <= width { line.to_owned() }
    else { "${line[..width - 3]}..." }
}

pub fn main() -> u8 {
    let width = std.num.parse_u64("20") ?? 80
    if width > 2 {
        dbg(preview("Bug fixes and performance improvements.", width))
    } else {
        dbg("Too narrow")
    }
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

After running the example, change `width > 2` to `width >= 2`. Leave the input at `"20"`.

With `width > 2`, the compiler could prove that the width passed to `preview` was at least 3, but with `width >= 2` it can't.

## Learn More

There are a couple of things you can't try in this playground.

With [model checking](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/testing.md#pkgverify), for example, we could model how our CLI handles responses from the primary server and its mirror. Blood could then check if there's any sequence of events in this model where we end up printing the release notes twice.

Blood also supports [incremental checks and tests](https://github.com/anomalyco/blood/blob/v0.0.20/README.md). If all we changed was how we truncate the preview, `blood check` could reuse earlier work and `blood test` could skip the test for saving the file.

You can find more [examples](https://github.com/anomalyco/blood/blob/v0.0.20/examples/README.md) in the Blood repository. Once you [install Blood](https://github.com/anomalyco/blood/blob/v0.0.20/README.md#get-started), you can also read the [guides](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/README.md) offline using `blood guide`.

Programs here run without network access and are stopped after 12 seconds.

This playground is powered by [Codapi](https://github.com/nalgeon/codapi/). A huge thank you to its creator, [Anton Zhiyanov](https://github.com/nalgeon).
