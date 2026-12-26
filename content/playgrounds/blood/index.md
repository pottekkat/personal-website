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

[Blood](https://blood-lang.org/) is a new systems programming language. It compiles to native code and aims to be memory safe without a garbage collector.

If that sounds like Rust, the interesting part is what else the compiler checks. A Blood function has to say what it touches (files, the network, the clock) and which errors it can return. If you ignore either, your program does not compile.

This interactive playground is an introduction to Blood and what these ideas mean in practice, directly in your browser. I mostly write Go, so I will compare the two along the way.

> [!NOTE]
> Blood is in [early pre-alpha](https://github.com/anomalyco/blood/blob/v0.0.20/README.md) and will change a lot. This playground runs Blood 0.0.20, so code from newer docs might not work here. It is also not affiliated with the Blood project.

## Say Hello

Let's start with the obvious one:

```rust {title="main.blood"}
pub fn main() needs { std.sys.Stdio } fails { std.sys.IoError } {
    let name = "Blood"
    std.sys.Stdio.write_out("Hello from $name!\n")?
}
```

{{< codapi sandbox="blood" editor="basic" >}}

That is a long first line for a hello world, but it tells you everything the program does. It `needs` standard I/O to print, and it `fails` with an I/O error if it can't. The `?` marks the exact place where it can fail.

The rest of this page is mostly about these two words.

> [!TIP]
> You can edit all the examples on this page. Try changing the name and running it again.

## Declare What You Touch

Let's build something small: pagination for a list of books. The page size comes from a config file, `page_size.txt`, and we use 25 if there is no such file:

```rust {title="main.blood"}
fn page_size() -> u64 {
    let text = std.sys.Fs.read_text("page_size.txt") ?? ""
    std.num.parse_u64(text.trim()) ?? 25
}

pub fn main() -> u8 needs { std.sys.Fs } {
    dbg(page_size())
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

`dbg` prints a value with the file and line it came from. It is meant for debugging, so you can use it anywhere without declaring standard I/O. The `0` at the end is the exit code of the program. The last expression in a function is its return value, so there is no `return` here.

This does not compile. `page_size` reads a file, but its signature does not say so. Change the first line to this and run it again:

```rust
fn page_size() -> u64 needs { std.sys.Fs } {
```

You should see `25`. The sandbox does not have a `page_size.txt` file, and `??` uses the value on its right when the call on its left fails.

In Go, a `func pageSize() int` could be reading a file, calling an API, or deleting your home directory. You won't know until you read its code and the code of everything it calls. In Blood, [it is in the signature](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/effects.md#signatures), and a function that calls `page_size` has to declare it too. It goes all the way up to `main`, where Blood connects it to the real file system.

## Swap the File System

But what do we get for all this extra typing?

Think about how you would test `pageSize` in Go. You would change it to accept an [`fs.FS`](https://pkg.go.dev/io/fs#FS) or your own interface and then pass that through every function in between.

In Blood, the function already says that it needs a file system. So the caller can [provide a different one](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/effects.md#services-and-provide):

```rust {title="main.blood"}
fn page_size() -> u64 needs { std.sys.Fs } {
    let text = std.sys.Fs.read_text("page_size.txt") ?? ""
    std.num.parse_u64(text.trim()) ?? 25
}

pub fn main() -> u8 needs { std.sys.Fs } fails { std.sys.IoError } {
    dbg(page_size())

    provide { std.sys.MemFs } {
        std.sys.write_text("page_size.txt", "50")?
        dbg(page_size())
    }
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

The first call reads the real disk and returns `25`. The second one runs inside `provide`, where the file system is just memory, and returns `50`. We did not change a single line in `page_size`.

You would normally do this in a test, but it works in `main` too, so we can try it here.

The standard library has similar [stand-ins](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/testing.md#test-layers) for the clock, environment variables, and random numbers, which are the usual suspects behind flaky tests.

## Handle Every Failure

What if someone writes `fifty` in the config file? Our function quietly falls back to 25, and nobody finds out about the typo.

Let's make it fail instead. A function lists the ways it can fail with `fails`:

```rust {title="main.blood"}
struct BadPageSize { text: str }

fn parse_page_size(text: str) -> u64 fails { BadPageSize } {
    std.num.parse_u64(text.trim())
        ?? fail BadPageSize { text: text.clone() }
}

pub fn main() -> u8 {
    let size = parse_page_size("fifty")
    dbg(size)
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

This does not compile either, because `main` ignores the failure. The quickest fix is to add a default, `parse_page_size("fifty") ?? 25`. Try it.

Or you can catch the failure and do something useful with it:

```rust {title="main.blood"}
struct BadPageSize { text: str }

fn parse_page_size(text: str) -> u64 fails { BadPageSize } {
    std.num.parse_u64(text.trim())
        ?? fail BadPageSize { text: text.clone() }
}

pub fn main() -> u8 {
    let size = parse_page_size("fifty") catch {
        BadPageSize { text } => {
            dbg("$text is not a number, using 25")
            25
        }
    }
    dbg(size)
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

If this function is not the right place to handle it, `?` passes the failure on to the caller, like `return err` in Go. The function then has to list it in its own `fails`, as `main` did in our first example.

This should feel familiar if you write Go: errors are values, and you deal with them where they happen. But Go will happily compile `size, _ := parsePageSize("fifty")` and most likely leave you with a page size of 0. And a Go signature usually only says `error`, while a Blood signature says [which ones](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/effects.md#failures---trycatch).

## Rule Out Bad Values

Speaking of 0, what happens when we divide by it?

```rust {title="main.blood"}
fn pages(books: u64, size: u64) -> u64 {
    (books + size - 1) / size
}

pub fn main() -> u8 {
    dbg(pages(120, 25))
    dbg(pages(120, 0))
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

The first call works, and the second one crashes the program, as it would in Go.

We could check for 0 inside `pages`, but then we also have to decide what to return. A better solution is to make a type that can't be 0:

```rust {title="main.blood"}
type PageSize = u64 where self >= 1 && self <= 100

fn pages(books: u64, size: PageSize) -> u64 {
    (books + size - 1) / size
}

pub fn main() -> u8 {
    let size = std.num.parse_u64("0") ?? 25
    dbg(pages(120, size))
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

Now the program does not compile. `size` could be any number, and the compiler wants proof that it is between 1 and 100. A plain old `if` is enough:

```rust
if size >= 1 && size <= 100 { dbg(pages(120, size)) }
```

Replace the `dbg` line with this and run it again. It prints nothing because 0 is not a valid page size. Try changing `"0"` to `"25"`.

Blood can also do this check for you. `PageSize.check(size)` returns an `Option`, which is either the valid page size or `.None`. We will use it in the last example.

So you check the value once, where it enters your program, and every function that takes a `PageSize` can trust it.

## Borrow and Move

Without a garbage collector, something else has to make sure that you don't use memory after it is gone. In Blood, like in Rust, the compiler does this by [tracking who owns each value](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/ownership.md).

Here, we hold on to the first book and then add another one to the list:

```rust {title="main.blood"}
pub fn main() -> u8 {
    let books: Vec<str> = ["Dune", "Emma"]
    let first = books[0]
    books.push("Ulysses")
    dbg(first)
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

`first` is not a copy. It borrows from `books`, and pushing to `books` might move everything in it to a new place in memory. The compiler catches this and even suggests the fix: change `books[0]` to `books[0].clone()`.

You can run into a cousin of this bug in Go. Take a pointer to `books[0]`, append to `books`, and your pointer might still be looking at the old array. It won't crash, but changes to one won't show up in the other.

Functions follow the same idea. They can only read their parameters unless they ask for more:

```rust {title="main.blood"}
fn count(books: Vec<str>) -> u64 { books.len() }

fn add(mut books: Vec<str>, title: str) { books.push(title.clone()) }

fn archive(move books: Vec<str>) -> u64 { books.len() }

pub fn main() -> u8 {
    let books: Vec<str> = ["Dune", "Emma"]
    add(mut books, "Ulysses")
    dbg(count(books))
    dbg(archive(move books))
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

`count` reads the list, `add` changes it (`mut`), and `archive` takes it away for good (`move`). You write `mut` and `move` in the call as well, so you can see what happens to `books` without looking up each function.

What happens if you call `count(books)` after `archive`?

If you have fought with lifetimes in Rust, you will be glad to know that Blood does not have any to write.

## Generate the Boring Code

Our API has to return the page as JSON. `@derive` writes that code for you when the program compiles:

```rust {title="main.blood"}
@derive(std.Json)
struct Page {
    books: Vec<str>,
    @std.Json(rename: "pageSize")
    page_size: u64,
    @std.Json(omit_empty: true)
    next: Option<str>,
}

pub fn main() -> u8 {
    let page = Page { books: ["Dune", "Emma"], page_size: 2, next: .None }
    dbg(std.json.encode(page))
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

`next` is empty, so it is left out. Change `.None` to `.Some("/books?page=2")` to see it in the output.

These look a lot like struct tags in Go. But struct tags are just strings, so if you write `omitemty`, Go compiles it, `go vet` is happy, and your API returns `"next":null`. Try making the same typo here.

## Race Two Requests

Finally, let's say we have two copies of our database and want the answer from whichever replies first. Here, `sleep` pretends to be the database:

```rust {title="main.blood"}
pub fn main() -> u8 fails { std.tasks.Cancelled } {
    provide { std.tasks.PoolTasks } {
        let source = race {
            { std.tasks.sleep(std.time.millis(400))?; "primary" },
            { std.tasks.sleep(std.time.millis(10))?; "replica" },
        }
        dbg(source)
    }
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

`provide` shows up again, this time to run the tasks on a pool of threads. A sleeping task can be cancelled, and `main` has to list that as a failure too.

`race` returns the first result, cancels the other task, and [waits for it to stop](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/concurrency.md#scoped-tasks). In Go, you would use two goroutines, a channel, and a context, and you have to remember to cancel the slower one or it keeps running.

Try swapping the two numbers. Who wins now?

## Test With Random Inputs

So far, we have only run programs, but Blood also comes with a test runner that I don't want to leave out.

Remember the `+ size - 1` in our `pages` function? It rounds up so that the last few books get a page. Let's say we forgot it:

```rust {title="main_tests.blood"}
fn pages(books: u64, size: u64) -> u64 { books / size }

test "every book fits on a page" (seed: u64, mut random: std.Tape) {
    let books = random.pick(1000)
    assert pages(books, 25) * 25 >= books
}
```

{{< codapi sandbox="blood" command="test" editor="basic" >}}

We did not write any test cases here, only a rule that should always be true. Blood picks random numbers of books and finds that the rule breaks for 535 books, the number at the end of the `original` line. It then keeps looking for a smaller number that also breaks it and ends up at 1, at the end of the `reduced` line. One book, zero pages. That's a much easier bug to understand.

Now, change `books / size` to `(books + size - 1) / size` and run it again. The test passes.

## Learn More

These are good places to go next. If you [install Blood](https://github.com/anomalyco/blood/blob/v0.0.20/README.md#get-started), `blood guide` also prints the docs right in your terminal:

- [Blood guides](https://github.com/anomalyco/blood/tree/v0.0.20/docs/guide): short reference pages on each topic, including [the language](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/language.md), [effects and errors](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/effects.md), [ownership](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/ownership.md), [concurrency](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/concurrency.md), and [testing](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/testing.md)
- [Traps and gaps](https://github.com/anomalyco/blood/blob/v0.0.20/docs/guide/traps.md): common mistakes and what Blood does not have yet
- [How the Blood compiler writes Blood](https://github.com/anomalyco/blood/blob/v0.0.20/docs/blood-style.md): the style guide the authors follow, with the reasons behind it
- [Examples](https://github.com/anomalyco/blood/blob/v0.0.20/examples/README.md): small programs, ordered by size
- [Security policy](https://github.com/anomalyco/blood/blob/v0.0.20/.github/SECURITY.md#what-blood-does-and-doesnt-protect): known gaps in the ownership checker, worth knowing before you build anything serious

## Have Fun!

That's it for the introduction! Here is everything put together for you to play around with. Try changing the page size to `0`, `fifty`, or `3`:

```rust {title="main.blood"}
type PageSize = u64 where self >= 1 && self <= 100

struct BadPageSize { text: str }

@derive(std.Json)
struct Page {
    books: Vec<str>,
    @std.Json(rename: "totalPages")
    total_pages: u64,
}

fn page_size() -> PageSize needs { std.sys.Fs } fails { BadPageSize } {
    let text = std.sys.Fs.read_text("page_size.txt") ?? "25"
    let size = std.num.parse_u64(text.trim())
        ?? fail BadPageSize { text: text.clone() }
    PageSize.check(size) ?? fail BadPageSize { text: text.clone() }
}

fn first_page(books: Vec<str>, size: PageSize) -> Page {
    let shown: Vec<str> = []
    for book in books {
        if shown.len() < size { shown.push(book.clone()) }
    }
    Page { books: shown, total_pages: (books.len() + size - 1) / size }
}

pub fn main() -> u8 needs { std.sys.Fs } fails { std.sys.IoError } {
    let books: Vec<str> = ["Dune", "Emma", "Ulysses", "Dracula", "Ivanhoe"]

    provide { std.sys.MemFs } {
        std.sys.write_text("page_size.txt", "2")?

        let size = page_size() catch {
            BadPageSize { text } => {
                dbg("$text is not a valid page size, using 25")
                25
            }
        }
        dbg(std.json.encode(first_page(books, size)))
    }
    0
}
```

{{< codapi sandbox="blood" editor="basic" >}}

Programs here run without network access and are stopped after 12 seconds.

This playground is powered by [Codapi](https://github.com/nalgeon/codapi/). A huge thank you to its creator, [Anton Zhiyanov](https://github.com/nalgeon).
