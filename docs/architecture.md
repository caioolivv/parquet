# Architecture

How Parquet is put together, and the rules that keep it that way. Each class
stands for something real: a layout tree, a stack, a drag, the lock screen.
Each piece of state has one owner. Changes flow in one direction, from
Mutter's events to the model and back out to the screen.

## Layers

Every module belongs to one layer, and lives in its folder under `src/`.
Imports point down the list, never up. Only the core imports from every
layer. Lint refuses an import that points up, or across between placement,
UI and input.

1. **Model** (`model/`): layout state and the computation over it. No
   `gi://` or `resource://` import and nothing from another layer, so it is
   unit-tested under Node; lint enforces both. The layout tree, insertion,
   refit and float geometry live here. So do the gi-free utilities every
   layer uses: logging, the work counters and string formatting.
2. **Shell services** (`shell/`): each wraps a Mutter or Shell object and
   reports what happens to it, such as windows being managed, workspaces,
   the lock screen, settings and keybindings.
3. **Placement, UI and input** (`placement/`, `ui/`, `input/`): moving
   windows on screen with their animations, the actors Parquet draws (stack
   bars, thumbnails, the panel button), and pointer and keyboard grabs. These
   three sit side by side and don't import each other.
4. **Core** (`core/`): the coordinator, which builds the rest and routes
   events between them, the schedule of its relayouts, and the user's
   commands, a function module the coordinator hands its components to.
   `extension.ts` builds the coordinator in `enable()` and destroys it in
   `disable()`; it and `prefs.ts`, the entry points, sit at the root of
   `src/`.

The preferences window is a separate process. It shares only the model and
the GSettings schema with the extension, and asks it for a window pick over
D-Bus, through the interface the model describes. So is `ruleWindow.ts`, the window
that asks what to do with a picked one: the extension starts it, tells it
what to offer on its standard input and reads the choice from its output.

## How a change flows

1. An event reaches a shell service: a window opens or closes, a monitor
   changes, a key is pressed, a drag ends, a setting changes.
2. The coordinator passes it to the owner of the state it affects, and that
   owner updates its state. A new window becomes a leaf in the layout tree;
   a floated window is marked floating.
3. The coordinator requests a relayout. Requests are merged, so at most one
   relayout runs per frame.
4. Frames are computed from the model by pure functions.
5. Placement moves the windows, and the views follow.
6. Whatever Mutter or an app does in response arrives as a new event at
   step 1.

The model is the source of truth. A window's position on screen is output
computed from the model. Parquet reads geometry back from Mutter only to
learn what the user or the app changed, such as a resize or a minimum
size, and that change goes through step 2 like any other.

## Classes and function modules

- **A class owns state, or resources that must be released.** The state
  has rules that must stay true, such as a window being in at most one
  layout tree. The resources are signal connections, main-loop sources,
  actors, grabs and `MetaWindow` references. The class is the only code that
  writes its state. Other code changes it by calling methods named after
  what the user or the domain does (`toggle`, `insertWindow`), not setters.
- **Everything else is a function module.** Computation that turns inputs
  into outputs is exported functions over plain data. That is the default:
  it needs no lifecycle and is tested under Node.
- **A class with no state is a function module.** So is one that holds only
  its own dependencies.
- **Pure and shell-bound is a separate question.** A class that owns state
  and needs no Mutter call, like the layout model, has no `gi://` import
  and is tested under Node like the function modules.
- **State handed out for reading is still written by its owner.** The
  layout model hands out its trees, and the functions of `model/` change
  a tree in place: an insert, a refit, an edit's undo. Only the layout
  model calls them on the trees it holds. Any other code changes a tree
  through the model's methods. A copy, such as the one a tile prediction
  works on, belongs to whoever made it.
- **A class is named after the thing it stands for**, in the user's terms
  or Mutter's: a stack, a tab, a drag, the lock screen. Don't use a suffix
  that names an activity instead of a thing (`Helper`, `Utils`, `Handler`,
  `Events`). A name that mirrors Mutter's own (`WorkspaceManager`) is fine.
- **Keep the surface small.** Fields are private, and a method is public only
  when another module calls it.
- **Composition, not inheritance.** Subclass only the platform's bases:
  `Extension`, `ExtensionPreferences`, `GObject.registerClass`. An interface
  exists for a hooks boundary (below) or for at least two implementations.
- **No module-level mutable state.** The exceptions are the log level, the
  `Stats` counters, and caches of platform objects that live as long as the
  process, such as a registered GObject class or a shader snippet. Anything
  else, like the motion of the current relayout, belongs to an instance
  and is passed on as a parameter.

## Lifecycle

- A component that lives as long as the extension is enabled has no side
  effects in its constructor. It connects and arms in `start()`.
- An object made when it is needed, such as a tab, a thumbnail or the panel
  button, builds its actors and connects in its constructor.
- Either way, one method undoes everything the object did: `destroy()`. It
  can be called twice. Some state is reset during normal use, such as focus
  mode ending when the screen locks. That reset keeps a name of its own. A
  pure class has nothing to release and has no teardown.
- A class that keeps `MetaWindow` references drops them in `forget(window)`,
  called when the window is unmanaged.
- Nothing stays connected or armed after `disable()`, and nothing is armed
  at rest. The `idle-work` scenario checks the second.

## Communication

- **Services report facts through subscriptions.** `onX(callback)` returns
  the function that unsubscribes. The subscriber keeps that function and
  calls it in its own teardown.
- **A component that needs its owner gets a hooks interface** passed to its
  constructor. The interface lists exactly what the component calls, never
  the owner itself. A hooks interface with more than a handful of members is
  a sign that the component and its owner split one piece of state between
  them. Move that state to one side.
- **A component may be given a lower-level one to use**, as stacks are
  given the window hider. Components on the same level don't call each
  other. The coordinator routes between them.

## The coordinator

The coordinator is the composition root. It builds the components,
subscribes to the services and passes each event to the owners it concerns.
It also sequences work that crosses owners, such as one relayout after a
window moves between screens. It owns no domain state. When the coordinator
starts keeping a map of windows or a pending flag, that state has an owner
it should move to, or a new class should be made to own it.
