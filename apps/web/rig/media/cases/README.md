# Cases

One command joins real browsers to one server and checks what people see, hear and are told. Expected
is what LiveKit 1.14.1 does. A case is written against it, and a surprise there is written down as
LiveKit's behaviour.

```sh
flock -o ~/.cache/achilles-heavy.lock timeout -k 20 12m \
  bun rig/media/cases/run.ts --recipe rig/media/recipes/livekit.json --browser chrome --group 1
```

from `apps/web`. `--list` prints the groups and cases, `--case mute,kick` runs only those, and `--break`
breaks every case on purpose. The last line is `suite: PASS` or `suite: FAIL`, the exit code 0 or 1.
`NOT TESTED` means that a case could not make the situation it is about. It is never a pass.

The cases of a group share one stack, each in a room of its own. Ana has a browser alone, because only
she can lose her network. Ben and cleo share one, and so do dan and eli.

## A case

A case is one file in `suite/`, listed in `list.ts`: the people, the steps, and the checks.

- `step` does something. Every deadline counts from the moment the last step was done, for a cut from the
  moment the network was free again.
- `until` waits for a check to hold, `stays` wants it to hold the whole time, and `asks` puts a question
  to a page or the server until the answer is right. None of them sleeps to be safe: `until` goes on as
  soon as it can. What counts is when something happened, not when word of it came. `lasts` is `stays`
  counted from now: after an `until`, it asks that what came is not taken back.
- `broken` names one way to break the case and the check that has to fail then. A step is replaced, or
  events are changed. `--break` passes only when that check fails, and no other did before it.
- A check that something does not happen also holds when nothing happens at all. So something else in the
  case has to show that the thing was there: `arrives` before `leaks`, an answer before what is in it.
- `note` prints a fact behind the case. The client may resume after a cut of 8 s or not notice it at all.
- `NotTested` is thrown when the situation did not come about, for example a cut that took too long, or one that
  stopped no packet.

The cut of `full-reconnect` lasts at least 20 s, and longer until the client of ana says that it connects
anew and ben is told that she left. A client that comes back earlier may get its old place again, and then
the case says nothing about a new one.

`__tests__/suite.test.ts` plays cases against a made-up server, a good one and ones with a fault. A new
check there shows that it can fail without a browser.

`--from <file>` runs the cases of a file outside this folder. `kit.ts` says what such a file exports.

## A stack of its own

A case with `setup` is not put in one stack with the others, only with those that name the same setup.
A setup says who shares a browser, or which other recipe of the same server is needed. That recipe lies
next to the one that was given: for `my-server.json` the case `h264-publisher` takes
`my-server.vp8-only.json`, the same server with a room that allows only VP8 and Opus. Without that file
the case is `NOT TESTED`.

- `tcp-only` and `udp-dies` drop the UDP packets between ana and the server and leave TCP alone.
- `nine-and-a-screen` needs a machine with little else to do. The rules by which the comparison throws a
  run away decide whether it counts: a page that stood still, pictures that were not painted, or a browser
  that was held back give `NOT TESTED`, also when everybody saw everybody.
- `h264-publisher` offers H.264 and nothing else, also when the room says that it does not want it, because
  the client library would change to VP8 by itself. A browser without H.264 gives `NOT TESTED`. A server
  that leaves the offer without an answer fails.
- `track-facts` compares with what Chrome sends. Firefox gives `NOT TESTED`.
- `many-tracks` needs the image `livekit/livekit-cli:v2.20.1` on the machine.

## People without a browser

`wired` lets somebody join who speaks only the signalling (`wire/`). They live in the driver, because nothing
else is on the closed network, and need no container and no memory of their own.

- Everything the server says to them is an event `signal.<name of the message>`, with the fields of the
  protocol. `signal.closed` is the end of the connection, and `signal.unreadable` stands for something that
  is no message: no check of a case holds after it. Tokens and logins are cut out before that.
- They answer an offer without media behind it, or hold the answer back with `holdsAnswers`. A server lets
  somebody go whose media never comes, so a case has only some seconds after an answer.
- `address` is `ours` for the one our product joins with, on which only the client makes offers. On `older` the
  server makes them too.
- Three checks hold a server to a rule of the rig and not of the protocol: a candidate has the one address of the
  server, a ping is wanted every 10 s at most, and a room without people stays for 30 s at most.
- A case with `people: []` and `setup: NOBODY` starts no browser. It may run on a busy machine.
- `goesOn` wants a track to come all the time since the step began, where `arrives` is content when it is there
  in the end.
