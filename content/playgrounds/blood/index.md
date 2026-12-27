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

When you review an orders API, `now > expires_at` hardly looks worth stopping at. But that one character determines whether a token still works at its expiry time, and a test that checks a minute later won't catch it.

I mostly write Go. Here I'll use [Blood](https://blood-lang.org/), a new systems programming language that compiles to native code and WebAssembly, to work through a few of these bugs. Blood makes functions declare services like the clock in their signatures, so we can see the dependency when reviewing the code and replace it in a test.

I don't think we are going to write much Blood by hand. Our coding agents will do most of the writing. So I'll skip the syntax lessons and show you what Blood can check for us when we are going through all that code.

> [!NOTE]
> Blood is in [early pre-alpha](https://github.com/anomalyco/blood/blob/v0.0.20/README.md) and will change a lot. This playground runs Blood 0.0.20, so code from newer docs might not work here. It is also not affiliated with the Blood project.
>
> Blood still [misses some ownership bugs](https://github.com/anomalyco/blood/blob/v0.0.20/.github/SECURITY.md#what-blood-does-and-doesnt-protect), and native code you link can use all of your program's privileges.

## Testing Expiry with a Replaceable Clock

Our orders API accepts tokens that expire after 30 minutes. We can test the expiry without waiting half an hour or hoping the test runs at just the right moment.

`is_expired` declares that it reads the clock with [`needs`](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/effects.md#signatures). In the test, `provide` supplies a [clock we control](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/testing.md#test-layers). `advance` moves it forward by 30 minutes.

Click "Run". The `main_tests.blood` examples run `blood test`, and you can edit every example on this page.

```rust {title="main_tests.blood"}
fn is_expired(expires_at: i64) -> bool needs { std.sys.Clock } {
    std.time.wall_ns() > expires_at
}

test "a token expires after 30 minutes" {
    provide { std.sys.Clock.Test } {
        let ttl = std.time.seconds(30 * 60)
        let expires_at = std.time.wall_ns() + ttl.ns
        assert !is_expired(expires_at)

        std.sys.Clock.Test.advance(ttl)
        assert is_expired(expires_at)
    }
}
```

{{< codapi sandbox="blood" command="test" editor="basic" >}}

The test fails at the second assertion. At exactly the expiry time, we still accept the token. JWTs must be [rejected at the expiry time or later](https://www.rfc-editor.org/rfc/rfc7519#section-4.1.4), though the standard allows leeway for clock skew. This test allows no clock skew.

Change `>` to `>=` and run the test again. It passes.

Now remove `needs { std.sys.Clock }` from `is_expired`. The compiler refuses the call to `wall_ns`, which uses the clock service. Without `needs`, this helper can't read that service. You can check that from its signature.

## Catching Export Leaks with Linear Types

Our API also exports orders to CSV. If the disk fills up during a write, we still have to close the file. Otherwise every failed export leaks a descriptor until the server runs out.

Before you click "Run", can you spot where we could skip closing the file?

```rust {title="main_tests.blood"}
fn export(csv: str) needs { std.sys.Fs } fails { std.sys.IoError } {
    let file = std.sys.Fs.open("orders.csv", std.sys.OpenHow.Truncate)?
    std.sys.Fs.write_all(file, csv)?
    std.sys.Fs.close_quiet(move file)
}

test "export orders to a CSV file" {
    provide { std.sys.MemFs } {
        export("id,total\n1,45\n")?
        assert std.sys.Fs.read_text("orders.csv")? == "id,total\n1,45\n"
    }
}
```

{{< codapi sandbox="blood" command="test" editor="basic" >}}

`fails` lists the I/O error `export` can return, and `?` passes it to the caller. If `write_all` fails, that return happens before `close_quiet`.

The compiler catches this before the test runs. We didn't have to fill a disk, or even get the in-memory file system (`MemFs`) to fail a write.

A file descriptor is [linear](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/ownership.md#linear-types). We have to give up ownership exactly once, including on early returns. `move file` hands ownership to `close_quiet`. An ordinary value like a string can simply go out of scope.

Move the last line of `export` above `write_all` and add `defer`, so it reads `defer std.sys.Fs.close_quiet(move file)`. The test passes now. The move is deferred too, so we can still use `file` for the write before closing it on the way out.

Blood checks ownership at compile time without a garbage collector.

## Racing Replica Reads with Structured Concurrency

To get an order total, suppose we send the same read query to two database replicas and use the first response. This costs an extra query, but lets us avoid waiting for a slow replica.

There is no database or network access here. The sleeps simulate the queries under [`Tasks.Deterministic`](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/concurrency.md), a scheduler that runs tasks in a predictable order.

```rust {title="main.blood"}
struct Unavailable { replica: str }

fn replica_a() -> u64 needs { std.tasks.Tasks } fails { std.tasks.Cancelled, Unavailable } {
    std.tasks.sleep(std.time.millis(10))?
    fail Unavailable { replica: "a" }
}

fn replica_b() -> u64 needs { std.tasks.Tasks } fails { std.tasks.Cancelled } {
    errdefer { dbg("Cancelled the query to replica b") }
    std.tasks.sleep(std.time.millis(200))?
    45
}

pub fn main() -> u8 fails { Unavailable, std.tasks.Cancelled } {
    provide { std.tasks.Tasks.Deterministic } {
        let total = race { replica_a()?, replica_b()? }
        dbg(total)
    }
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

Replica a was faster at failing than b was at answering. An error counts as a response in [`race`](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/concurrency.md#scoped-tasks), so we cancelled a query that could have succeeded.

Notice that the cancellation message comes before `blood failure`. `race` waits for the cancelled task to clean up before returning. Here cancellation interrupts the sleep with `Cancelled`, and [`errdefer`](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/effects.md#defer-and-errdefer) prints the message on failure.

Change `race` to `race_ok` to wait for the first successful response. We get the total from b.

With `race_ok` still in place, remove `Unavailable,` from `main`'s `fails`. It won't compile. Both functions list `Cancelled` because their sleeps can be cancelled. Going by those signatures, the compiler can't rule out both queries failing. In that case, `race_ok` returns the first error, which could be `Unavailable`.

> [!TIP]
> [`dbg`](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/testing.md#tests-and-assertions) prints values for debugging.

## Finding Copies in a Loop with an Allocation Budget

Let's count a customer's orders in a CSV export. Copying an ID for every row means a million allocations for a million orders, just to compare strings.

The rows start with 36-character customer UUIDs. I've set a [budget](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/perf.md#budgets-and-overflow) of zero heap allocations on the private counting function.

```rust {title="main.blood"}
fn customer_id(row: str) -> str {
    row[..36]
}

@budget(max_heap_allocs: 0)
priv fn count_orders(rows: [str], customer: str) -> u64 {
    let count = 0
    for row in rows {
        if customer_id(row) == customer { count += 1 }
    }
    count
}

pub fn main() -> u8 {
    let csv = "7c9e6679-7425-40de-944b-e07fc1f90ae7,45\n550e8400-e29b-41d4-a716-446655440000,20\n7c9e6679-7425-40de-944b-e07fc1f90ae7,12"
    dbg(count_orders(csv.lines(), "7c9e6679-7425-40de-944b-e07fc1f90ae7"))
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

The [runtime trap](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/traps.md#runtime-traps) points to the slice in `customer_id`. Returning `str` copies the ID. A string only holds [23 bytes inline](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/bytes.md#ownership-and-copies), so every row needs a heap allocation.

Change `-> str` to `-> view str` in `customer_id`. It prints 2 within budget. `csv.lines()` allocates before we enter `count_orders`. During counting we can borrow each ID long enough to compare it.

## Shrinking Pagination Bugs with Property Tests

The orders list needs a page count. Rounding down would leave the last few orders off the pages the client knows to request.

I could write tests for a few specific counts. Or I could have Blood generate counts and check that the pages have enough space for every order. That's the [property](https://github.com/anomalyco/blood/blob/v0.0.20/README.md#find-a-pagination-error) below. The test runner uses `seed` to set up `random`, which picks the order count.

```rust {title="main_tests.blood"}
fn page_count(orders: u64, page_size: u64) -> u64 {
    orders / page_size
}

test "every order is on a page" (seed: u64, mut random: std.Tape) {
    let orders = random.pick(1000)
    assert page_count(orders, 25) * 25 >= orders
}
```

{{< codapi sandbox="blood" command="test" editor="basic" >}}

Compare the last number on the `original:` and `reduced:` lines. Blood found the bug with 535 orders, then reduced the input to 1. A customer with one order gets zero pages.

Replace `orders / page_size` with `(orders + page_size - 1) / page_size` to round up. Run the test again. It passes the eight runs for the default seeds, 0 to 7. These generated counts are small enough that the addition can't overflow.

## Checking Page Sizes with a Refined Type

A client can send `?page_size=0`, which would make our page-count calculation divide by zero and [trap](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/traps.md#runtime-traps). Let's require a page size between 1 and 100.

With a [refined type](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/language.md#types--ownership), that restriction is part of the argument's type. The string `"0"` stands in for the query parameter. `?? 25` uses 25 if parsing fails.

```rust {title="main.blood"}
type PageSize = u64 where self >= 1 && self <= 100

fn page_count(orders: u64, page_size: PageSize) -> u64 {
    (orders + page_size - 1) / page_size
}

pub fn main() -> u8 {
    let page_size = std.num.parse_u64("0") ?? 25
    if page_size >= 1 && page_size <= 100 {
        dbg(page_count(535, page_size))
    } else {
        dbg("400 Bad Request")
    }
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

We print `400 Bad Request` for zero. To see what the compiler learned from the `if`, remove `page_size >= 1 && ` from the condition and run it again.

The compiler can no longer prove that `page_size` is at least 1, so it rejects the call to `page_count`. This happens before the program runs, whatever value the client sent.

## Learn More

A couple of Blood's features need more than this sandbox. With [model checking](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/testing.md#pkgverify), you could build a small model of the replica requests and check whether any sequence of responses makes the handler answer twice.

Blood also supports [incremental checks and tests](https://github.com/anomalyco/blood/blob/v0.0.20/README.md). Edit the page-count calculation and Blood keeps the check results that still apply. The expiry test doesn't need another run.

You can find more [examples](https://github.com/anomalyco/blood/blob/v0.0.20/examples/README.md) in the repository. Once you [install Blood](https://github.com/anomalyco/blood/blob/v0.0.20/README.md#get-started), the [guides](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/README.md) are also available offline using `blood guide`.

Programs here run without network access and are stopped after 12 seconds.

This playground is powered by [Codapi](https://github.com/nalgeon/codapi/). A huge thank you to its creator, [Anton Zhiyanov](https://github.com/nalgeon).
