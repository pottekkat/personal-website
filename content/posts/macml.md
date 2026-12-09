---
title: "macml: A Go Library for Apple's Built-In Machine Learning Frameworks"
slug: macml
date: 2026-12-09T13:42:35Z
draft: false
toc:
  show: false
ShowRelatedContent: false
description: When you want to use the ML models on your MacBook, but you only write Go.
summary: I wrote a small Go library to work with the built-in machine learning models on my MacBook.
tags:
  - golang
  - ai
  - open source
  - macml
categories:
  - Open Source
series: []
places: []
aliases: []
cover:
  image: /images/macml/swift-banner.jpg
  alt: A swift flying in a clear blue sky.
  caption: Photo by [You Le](https://unsplash.com/@le_y0u) on [Unsplash](https://unsplash.com/photos/Rk4t115Cy7U).
  relative: false
fmContentType: Post (default)
---

Apple devices ship with machine learning models that can read text from images, transcribe audio, translate languages, and find names and places in text. Now the devices even run a small language model. They also have frameworks—[Vision](https://developer.apple.com/documentation/vision), [Speech](https://developer.apple.com/documentation/speech), [Translation](https://developer.apple.com/documentation/translation), [Natural Language](https://developer.apple.com/documentation/naturallanguage), and [Foundation Models](https://developer.apple.com/documentation/foundationmodels)—that let developers build on top of these models.

Of course, these frameworks are in Swift. As a self-identified Go absolutist (even with AI writing my code), I would have had to write [cgo](https://pkg.go.dev/cmd/cgo) bindings to Swift and have everyone building my app install Xcode. A better solution is to embed a pre-built Swift program and wrap it with the sweet syntax we're used to in Go.

That's [macml](https://github.com/pottekkat/macml), a Go library that lets you use all of these models without ever having to write Swift code. For example, to read the text in an image using the Vision framework:

```go
c, err := vision.NewClient(ctx, nil)
if err != nil {
	return err
}
defer c.Close()

res, err := c.RecognizeText(ctx, "hello.png", nil)
if err != nil {
	return err
}
for _, line := range res.Lines {
	fmt.Println(line.Bounds, line.Text)
}
```

```text {title="output"}
(41,55)-(398,92) Hello from macml
(37,145)-(450,190) The quick brown fox
```

The output shows the bounding box and the text.

## Installing macml

macml requires macOS 26 or later, Apple silicon, and Go 1.26 or later. To add it to your project, run:

```shell
go get github.com/pottekkat/macml
```

You can also test it out without writing any code. The repository includes [examples](https://github.com/pottekkat/macml/tree/main/examples) (`ocr`, `transcribe`, `entities`, and `ask`) that you can run directly:

```shell
# Download a test image from the repository
curl -LO https://raw.githubusercontent.com/pottekkat/macml/main/vision/testdata/hello.png

# Read the text in it
go run github.com/pottekkat/macml/examples/ocr@latest hello.png
```

```text {title="output"}
Hello from macml
The quick brown fox
```

## Using the Frameworks

macml has one package for each framework:

| Package | Framework | What it does |
| --- | --- | --- |
| [`vision`](https://pkg.go.dev/github.com/pottekkat/macml/vision) | Vision | Text recognition (OCR) |
| [`translate`](https://pkg.go.dev/github.com/pottekkat/macml/translate) | Translation | Offline translation |
| [`speech`](https://pkg.go.dev/github.com/pottekkat/macml/speech) | Speech | Transcription with word timings |
| [`nl`](https://pkg.go.dev/github.com/pottekkat/macml/nl) | Natural Language | Language detection, named entities, tokenization |
| [`fm`](https://pkg.go.dev/github.com/pottekkat/macml/fm) | Foundation Models | The on-device language model through an OpenAI-compatible API |

They all work similarly. For example, translating a sentence looks like this:

```go
res, err := c.Translate(ctx, "Where is the station?", "en", "es", nil)
if err != nil {
	return err
}
fmt.Println(res.Text)
```

```text {title="output"}
¿Dónde está la estación?
```

The `transcribe` example uses two of these to transcribe a French audio clip with the Speech framework and translate it to English with the Translation framework:

```shell
curl -LO https://raw.githubusercontent.com/pottekkat/macml/main/speech/testdata/fr.m4a
go run github.com/pottekkat/macml/examples/transcribe@latest -locale fr-FR -to en fr.m4a
```

```text {title="output"}
[0:00.2 - 0:03.4] Hello, I would like a coffee please
```

## Using the On-Device LLM

The `fm` package works a bit differently because macOS 27 includes an `fm` CLI that can start an OpenAI-compatible server (`fm serve`) for the on-device language model. `fm.Start` starts this server on a private Unix socket and gives you a base URL and an HTTP client that you can use with any OpenAI client library. The example below uses [openai-go](https://github.com/openai/openai-go):

```go
s, err := fm.Start(ctx, nil)
if err != nil {
	return err
}
defer s.Close()

client := openai.NewClient(
	option.WithBaseURL(s.BaseURL()),
	option.WithHTTPClient(s.HTTPClient()),
)
res, err := client.Chat.Completions.New(ctx, openai.ChatCompletionNewParams{
	Model:    "system",
	Messages: []openai.ChatCompletionMessageParamUnion{openai.UserMessage("Name three French cheeses.")},
})
if err != nil {
	return err
}
fmt.Println(res.Choices[0].Message.Content)
```

```text {title="output"}
Brie, Camembert, Roquefort
```

To use the `fm` package, you need macOS 27 with Apple Intelligence turned on, and you have to accept the Foundation Models terms once with `sudo fm license`.

You can view the source code and find more documentation at [github.com/pottekkat/macml](https://github.com/pottekkat/macml).
