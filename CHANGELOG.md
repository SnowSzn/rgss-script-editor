# Change Log

All notable changes to the "rgss-script-editor" extension will be documented in this file.

## [1.8.0] - 25/12/2026

### Added

- **Built-in MKXP-Z Debugger (`type: "rgss"`)** with zero external Ruby gem dependencies and full-speed execution via Ruby 3.x bytecode-targeted `TracePoint`s over authenticated loopback TCP (`127.0.0.1`):
  - Zero-config debugging via **`F5`**, the **Run and Debug** view, the tree view `...` menu (**Debug Game (MKXP-Z)**), or an optional `.vscode/launch.json` (`stopOnEntry`, `muteAudioOnPause`, `ignoreInternalGlobals`, `customArguments`)
  - Live line breakpoints, **conditional breakpoints**, **hit-count breakpoints** (`N`, `==`, `>=`, `>`, `<=`, `<`, `%`), and **logpoints** (with interpolated expressions and clickable `file:line` links in the Debug Console)
  - Full execution control: `Continue`, `Pause`, `Step Over`, `Step Into`, `Step Out`, `Restart`, and `Stop`
  - **Exception breakpoints**: **Uncaught Exceptions** (enabled by default with zero runtime overhead, pausing with full Call Stack and `$exception` before propagating to `ScriptLoader`) and opt-in **Raised Exceptions (`StandardError`)**
  - Hierarchical expandable inspection for **Locals**, **Self / Instance** (including `self.class` for singletons/class variables), curated **Globals**, Classes/Modules, `Array` (with pagination), `Hash`, `Struct`, and native RGSS types (**`Color`**, **`Tone`**, **`Rect`**, **`Table`**, **`Sprite`**, **`Viewport`**, **`Window`**, **`Bitmap`**, and **`Font`**)
  - **Inline variable editing (`setVariable`)** across locals, `@ivars`, `@@cvars`, globals, containers, `Struct` fields, and writable RGSS properties
  - **Debug Console & Watch** evaluation with side-effect-free autocompletion for locals, `@ivars`, `@@cvars`, globals, constants, and receiver methods (`.`)
  - **Safe Hover Inspection**: Ruby-aware hover provider backed by a Ruby 3.x runtime whitelist (variables, constants, `attr_reader`/`attr_accessor`, `Struct` fields, whitelisted read-only RGSS/Ruby getters, and `?` predicate methods), skipping regular `def` and `!` methods on hover with an informational tooltip to prevent accidental state mutations
  - Automatic MKXP-Z BGM muting while paused (`rgssScriptEditor.gameplay.debugMuteAudioOnPause`, default: `true`)
  - Configurable filtering of internal Ruby globals (`rgssScriptEditor.gameplay.debugIgnoreInternalGlobals`, default: `true`)
  - Instant rejection with a localized notification if launched against original RPG Maker executables (`Game.exe`)
  - `ScriptLoader.debug_mode?` predicate and startup log line (`Game debug mode: true/false`)
- **External scripts bundle file watcher (`Data/Scripts.{rxdata,rvdata,rvdata2}`)**: automatically detects external modifications containing unextracted scripts while the extension is running, releases the scripts watcher, resets the tree view back to the **Extract Scripts** welcome state, and displays a warning notification with an **Extract Scripts** shortcut to prevent data loss
- **Standalone Ruby (`.rb`) export & folder expansion**: `ScriptsController.createObfuscatedScript` enables exporting enabled or selected scripts/folders directly into a single `.rb` file (`merge`, `encoded`, or `custom` modes)

### Changed

- **Unified bundle/script export commands**: both **Create a Bundle File With Enabled Sections** and **Create a Bundle File With Selected Sections** now share an interactive workflow letting you pick the output format (**RPG Maker Bundle** or **Ruby Script `.rb`**) and mode (`Normal`, `Merge`, `Encoded`, or `Custom`), expanding selected folders in tree load order without duplicates
- **Standardized Ruby-only preload (`rgssScriptEditor.external.preloadFolder`)**:
  - Default value changed from `""` to `"./.rgss-script-editor/preload"`
  - Preload now loads Ruby scripts only using a 3-tier priority: (1) direct `.rb` file, (2) folder containing `load_order.txt` (strict order, entries relative to that folder), or (3) folder without `load_order.txt` loading all `*.rb` files alphabetically; missing or empty paths are silently ignored without errors
- Shortened status bar labels (`RPG Maker Project: ...` and `Choose RPG Maker Project`) and ordered RGSS status bar controls directly left of VS Code's built-in Debug button
- Updated `README.md` with full **MKXP-Z Debugging** documentation and unified export workflow

### Deprecated

- **`rgssScriptEditor.extension.recreateScriptLoader` is now deprecated and ignored**: the extension now always re-creates the Script Loader automatically when opening an extracted project to ensure compatibility with extension updates and the debugger

### Removed

- Removed binary bundle (`.rxdata` / `.rvdata` / `.rvdata2`) loading from `ScriptLoader` preload (use standalone `.rb` files, optionally obfuscated with `encoded` or `custom` mode, instead)
- Removed the redundant **Create an Obfuscated Bundle File With Enabled Scripts** command (superseded by the unified **Create a Bundle File With Enabled Sections** workflow)

### Fixed

- Silently skip `//` comment/header lines in `load_order.txt` inside `ScriptLoader` so they are no longer printed as `"Skipping: ..."` on game startup

## [1.7.3] - 23/12/2026

### Fixed

- Kept the script tree view empty (and scripts file watcher disabled) when the RPG Maker bundle still contains unextracted scripts, ensuring VS Code displays the **Extract Scripts** welcome view even if a `Scripts/` folder already exists on disk
- Updated the Ruby script loader signal handling (`ScriptLoader.setup_signal_handlers`) to use `'SYSTEM_DEFAULT'` for `SIGHUP` and `SIGTERM` on Unix-like MKXP/MKXP-Z runtimes, preventing uncaught `SignalException` dialogs when killing or restarting the game

## [1.7.2] - 23/12/2026

### Added

- Added built-in Linux external terminal presets for **Ptyxis** (`ptyxis`) and **Velocitty** (`velocitty`, Linux Mint), including auto-detection support

### Changed

- Restricted built-in `externalTerminal` presets (`auto`, `gnome-terminal`, `ptyxis`, `velocitty`, `kitty`, `konsole`, `alacritty`, `xterm`, `x-terminal-emulator`) to Linux, since RPG Maker VX Ace and MKXP-Z already provide native consoles on Windows; kept cross-platform `custom` mode for advanced setups
- Handled external terminal configuration errors via a controlled `GameLaunchConfigError` that logs a clean warning (without a stack trace) and displays a localized error notification with an **Open Settings** shortcut

### Fixed

- Guarded the `SIGHUP` trap in the Ruby script loader with `ScriptLoader.signal_supported?("HUP")` (`Signal.list.key?`), fixing `ArgumentError: unsupported signal 'SIGHUP'` when running MKXP-Z on Windows

### Removed

- Removed built-in Windows external terminal presets (`powershell`, `cmd`, `wt`)

## [1.7.1] - 23/12/2026

### Added

- Added bidirectional Linux/macOS Wine mismatch warnings before launching the game:
  - Inspects the executable's `MZ` (`0x4D 0x5A`) header (`fileutils.isWindowsExecutable`) instead of relying on file extensions
  - Displays a non-blocking warning notification with an **Open Settings** shortcut when `rgssScriptEditor.gameplay.useWine` is set for a non-Windows binary (e.g. MKXP-Z) or empty for a Windows binary, while still launching the game

## [1.7.0] - 22/12/2026

### Added

- Game terminal launch modes (`rgssScriptEditor.gameplay.launchMode`):
  - `direct`: launch the game executable directly without a terminal
  - `integrated`: run the game inside the VS Code integrated terminal (recommended for MKXP-Z stdout/stderr output)
  - `external`: run the game in an external OS terminal with built-in presets (`auto`, `gnome-terminal`, `kitty`, `konsole`, `alacritty`, `xterm`, `x-terminal-emulator`, `powershell`, `cmd`, `wt`) and `custom` template support (`rgssScriptEditor.gameplay.externalTerminalCommand`)
- Script bundle obfuscation modes (`rgssScriptEditor.external.compileObfuscation`):
  - `none`: standard multi-section bundle preserving tree structure
  - `merge`: merges all enabled scripts into a single `Main` script
  - `encoded`: merges and encodes all enabled scripts into a self-contained random-key XOR + Zlib + Base64 loader (compatible with RGSS1/2/3 and MKXP-Z without Ruby gems)
  - `custom`: passes the merged script through a user-defined external command (`rgssScriptEditor.external.compileObfuscationCommand`, trusted workspaces only), enabling workflows such as Ruby 3.x / MKXP-Z YARV bytecode compilation
- New command **Create an Obfuscated Bundle File With Enabled Scripts** with mode picker, confirmation dialog, and Save Dialog
- New **Refresh Script Tree** button (`rgss-script-editor.refreshTree`) to reload `load_order.txt` and rescan scripts from disk
- Persistent collapsed folder state per project stored in VS Code `workspaceState`
- Dynamic **Collapse All / Expand All** toggle button in the script tree toolbar
- Auto-generated `//` warning header at the top of `load_order.txt` (ignored by both the extension and the Ruby script loader)
- Automatic parent/ancestor folder checkbox synchronization:
  - Enabling a child enables its ancestor folders without enabling sibling children
  - Disabling all checkable children (or deleting/moving the last enabled child) automatically disables ancestor folders
- Comprehensive **Building & Distributing Your Game** workflow documentation in `README.md`

### Changed

- Simplified Linux Wine handling (`rgssScriptEditor.gameplay.useWine`): Wine is now used whenever `useWine` is non-empty (supporting leading env vars and extra arguments) and skipped when empty, allowing native Linux executables regardless of file extension
- Combined `editorTestMode`, `nativeConsole`, and `customArguments` automatically without duplicating flags (supporting quoted custom arguments)
- Show a warning notification instead of throwing an error with backtrace when attempting to launch the game while already running with `runGameBehavior` set to `nothing`
- Removed **Open Load Order File** from the tree view inline toolbar (remains available in the Command Palette)
- Added `SIGHUP` trap for MKXP/MKXP-Z in the Ruby script loader for clean shutdown when closing a terminal
- Updated project dependencies and migrated ESLint to flat config (`eslint.config.mjs`), resolving all security advisories

### Removed

- Removed `rgssScriptEditor.gameplay.automaticArgumentsDetection` setting (built-in flags and `customArguments` are now always combined)

### Fixed

- Fixed RGSS3 stdout redirection in `ScriptLoader.ensure_file_descriptor_validness` so MKXP/MKXP-Z is skipped
- Fixed new sections created or discovered inside disabled folders inheriting `true` instead of the parent folder's load state
- Fixed tree context-menu actions (`Delete`, `Cut`, `Copy`, `Toggle Load`, `Copy Path`, `Create Selected Bundle`) ignoring the right-clicked item when tree selection was empty or different
- Fixed section ordering bug when moving or pasting multiple sections at index `0`
- Fixed dotted folder and script names (e.g. `v1.2`, `Core.v2`) being truncated on creation, rename, or move
- Fixed `sectionRename` mutating the in-memory tree before `fs.renameSync` succeeded
- Fixed race condition and unhandled promise rejections when processing game exception dump files
- Fixed errors when changing settings or invoking project-dependent commands with no RPG Maker project active
- Fixed `openFolder` shell quoting issues by spawning OS file explorers directly without a shell
- Fixed deactivation cleanup by returning `manager.dispose()` from `deactivate()` and guarding each disposable
- Ignored benign `Canceled` RPC errors in `updateTextEditor` and hid tree view title actions until scripts are extracted

## [1.6.1] - 18/10/2025

### Fixed

- Redirects game's stdout and stderr properly in unix-like systems
  - Extension no longer creates a "CONOUT$" file in unix systems
- Normalized load order entries path to ensure consistency
  - Extension failed to process the same load order between Windows and Linux
  - Load order entries will be written using the POSIX standard separator
  - Load order entries are processed based on the user's OS

## [1.6.0] - 19/08/2025

### Added

- Added script loader preload
  - You can preload scripts before loading the game's scripts
  - You can preload from the following sources:
    - Bundle file (rxdata, rvdata and rvdata2)
    - Loose script file
    - Folder with a load_order.txt file
- Added script loader logging
  - Useful for RPG Maker XP and VX
  - Enable/disable using a extension setting

### Fixed

- Fixed load order recognized as a folder sometimes in the tree view
- Fixed uncaught error when showing peek menu with a empty backtrace
- Fixed load order backups folder setting description

## [1.5.5] - 21/05/2025

### Fixed

- Fixed bad file descriptor errors in the extension script loader
  - File descriptor is redirected to null (supressed) until process allocates the console

## [1.5.4] - 20/05/2025

### Fixed

- Fixed file system watcher resetting section load order

## [1.5.3] - 20/05/2025

### Fixed

- Assign the appropriate loading status when creating new sections

## [1.5.2] - 19/05/2025

### Fixed

- Fixed section checkbox state forced to true when creating sections

## [1.5.1] - 19/05/2025

### Fixed

- Fixed input window not showing the full list of invalid characters

## [1.5.0] - 19/05/2025

### Added

- Localization support
  - Added spanish localization
- Cut & Paste operations on the script editor
  - You can select a list of sections to cut and paste in the extension's script editor
  - All sections will move to the target avoiding overwrites
- Added a new command to copy the absolute path to the clipboard of a any section or sections
- Added a new command to copy the relative path to the clipboard of a any section or sections
- Added a new command to create a backup file of the current load order
- Added script name validation setting
  - Allows the extension to validate script names to meet the requirements of RPG Maker based on the Ruby version used
- Added a setting to insert encoding magic comment
  - Since v1.5.0 the enconding magic comment is no longer needed
  - Although, you can optionally enable this setting to insert them into scripts

### Changed

- Changed loader script from using `Kernel.require` and `Kernel.load` to `Kernel.eval` to load script files.
- Modified loader script to not suppress exceptions when creating the game log file
- Improved regular expressions to match invalid characters, depending on RGSS version
  - Validation of invalid characters is much more permissive now, allowing wide characters when supported.
- Modified section move operations to avoid overwriting sections in target folder
- Forced import operations to always create a folder, avoiding overwriting sections
- Improved script controller logic, should be more stable and efficient now
- Removed section priority attribute and used the position in the children array to determine their priority
- README has been improved to make it clearer and easier to read
- Improved description for all extension settings

### Fixed

- Fixed the problem that caused different scripts with the same name to be overwritten when extracting
- Fixed bugged tree view editor when changing between workspace projects
  - The script editor view was unnecessarily re-created between workspace changes
- Fixed drag & drop (section move) raising errors when the section was dropped in self or inside a child section
- Fixed empty icons for separators

## [1.4.1] - 13/09/2024

### Changed

- Removed unnecesary refresh call on the editor section expand/collapse callbacks
  - Script reveals on the editor view should be faster now on projects with many subfolders in depth
- Removed work-around to reveal editor section with 3 levels of depth or more

### Fixed

- Tree data item not found errors when revealing script sections on the script editor view

## [1.4.0] - 16/07/2024

### Added

- Added configuration to change the log files path
  - Moved all the extension's files and folders inside a parent folder to make it tidier
  - The script loader is now re-created when the game log file path is changed
- Drag and drop sections (folder/scripts) on the VSCode editor
  - You can drop sections from the extension's tree view directly on the editor
    - When a folder is dropped it will open all sections inside recursively
    - You can drop sections on different columns
- Compile enabled scripts using a keybind
  - You can use a keybind (CTRL+F5 by default) to quickly compile the current enabled scripts
  - The bundle file name is set to Scripts to match the RPG Maker bundle file name
  - You can use this to automatize the creation of a bundle file for game distribution.
- Copy and paste sections on the extension's tree view
  - You can copy any section on the tree view
    - Copied folders will keep all child sections
    - All sections will be saved in the clipboard
  - Paste any saved section on the clipboard anywhere on the tree
    - Pasted sections will make sure not to overwrite existing sections with the same name

### Changed

- Load order file uses the user selected EOL characters when created
- Extension shows an error message when it is not possible to move sections

## [1.3.1] - 21/06/2024

### Fixed

- Fixed an issue reveal script on the tree view
  - Due to VS Code limitations, the reveal depth allows up to three levels
    - The reveal operation failed when the script is more deep than three levels
- Fixed a problem when collapsing and expanding folders
  - The extension did not update the collapsible status of the folder
    - When the tree was refreshed, the collapsible status was reset to the default state

### Changed

- Changed debug to file option default value to false
  - Avoids unnecesary file write calls
  - Users can enable it manually when reporting bugs

## [1.3.0] - 20/06/2024

### Added

- The extension now automatically re-creates the script loader every time the user opens a folder if the scripts are already extracted
  - It is recommended to leave it active, so the extension can update the script loader between updates.
  - Optionally, it can be disabled, but the user will have to update the script loader manually with the corresponding command.
- Added run game behavior option
  - The user can choose how the extension behaves when trying to launch the game again.
  - You can choose between the following behaviors:
    - Nothing: Does nothing, this how RPG Maker behaves (default)
    - Kill and Run: Kills the current game process and runs it again
    - Allow Multiple: Allows the user to start more than one game process at the same time
- Added files EOL (End-of-File) option
  - Scripts are now created with the appropriate EOL characters
  - You can force the extension to use a specific EOL type (LF, CRLF)
  - You can also let the extension determine the appropriate EOL automatically
    - This is based on the operating system
- Import scripts from bundle files
  - You can import all scripts inside an RPG Maker scripts bundle file
  - Optionally, you can allow whether to overwrite existing scripts or not
- Added a file system watcher to detect the output file the game creates when an exception kills the game
  - In previous versions, the extension processes the game exception only it the game was launched from VS Code
  - If the extension is running. you can launch the game out of VS Code, and it will process the game output file
- Added a new command to reveal a script or folder on the operating system file explorer
  - Available in the context menu when selecting a script or a folder in the script editor view
- Added the possibility for developers to reload scripts on runtime **(EXPERIMENTAL)**
  - The script loader will load scripts again if a ResetLoader exception is raised
  - You can raise this exception anywhere on your code

### Fixed

- The extension now gets the appropriate game process PID instead of the shell process PID
  - The game processes are now properly killed when closing VS Code or switching between projects
- Fixed game process Errno::EBADF exceptions
  - Errno::EBADF was raised sometimes on RPG Maker VX Ace projects
    - The game fails to redirect output to the console output
  - Output is redirected to the null device if this happens to avoid crashes

### Changed

- Changed extension's auto process game error option
  - If enabled, the extension will automatically show the exception without asking the user to peek the backtrace
  - If disabled, it will ask the user before showing the exception information.

## [1.2.1] - 02/03/2024

### Changed

- Renamed some commands to make them clearer
- Improved the README file

### Fixed

- Fixed toggle section command not toggling the tree item with right click
  - Toggling a section with the context menu (right click) did not work if a section was selected on the tree

## [1.2.0] - 29/02/2024

### Added

- A new command to create a bundle file from the current selected editor sections on the tree view
  - You can select any group of sections on the tree view and create a bundle including only those sections
  - Sections will be included whether they are enabled or disabled

### Changed

- Modified create bundle file and create backup bundle file commands to adapt it to the new feature
- Renamed Create Script Loader command

## [1.1.0] - 01/02/2024

### Added

- Extension is now able to create a script tree and load order from a bundled scripts data file
  - Only bundled scripts data files created by this extension are supported
  - You will be able to restore the tree easily in case it was overwritten
- Allows the user to quickly create a back up file of the current enabled scripts in the tree
  - This process is the same as creating a bundle file but does it automatically
  - All backups are stored with a time stamp

### Changed

- Avoid creating empty backup files of the bundled scripts data if invalid
  - 'Invalid' means that only the script loader was inside of the bundled data file
- Bundle creation now allows to overwrite an existing file
- Modified some logging information to make it clearer

### Fixed

- Fixed folder recognition to avoid empty filesystem entries to be recognized as valid folders

## [1.0.11] - 27/01/2024

### Changed

- Reworded the description of the extension settings
- Removed an unnecessary load order refresh call
- Added a warning when deleting sections
- Bundle file created file extension is now automatically appended based on the RGSS version

## [1.0.10] - 25/01/2024

### Changed

- Changed save dialog default uri to the project's folder when creating a bundle file for convenience

## [1.0.9] - 25/01/2024

### Added

- Added the possibility of modifying the Wine command for Linux users
  - Turned Wine setting from a checkbox into an inputbox

### Fixed

- Cleaned the extension's output folder to ensure compatibility with case sensitive file systems

## [1.0.8] - 17/01/2024

### Added

- Added an information window when a workspace with more than one valid folder is opened.
- Game exceptions are now displayed with a timestamp of when they occurred.

### Fixed

- Game exceptions are now correctly written to the output file.
  - Script loader was writing serialized data in non-binary mode

## [1.0.7] - 13/01/2024

### Added

- Added a submenu in the script editor view with some useful commands
  - You can create sections now with an empty script editor tree

### Changed

- Logger output channel language id was changed to 'log' to support highlighting

### Fixed

- Logger is now properly disposed when extension is deactivated

## [1.0.6] - 12/01/2024

### Added

- Extension now provides a output channel to write log messages

### Changed

- Avoid the extension to restart when a configuration value changes.
  - When changing the relative path to the extracted scripts folder, a restart will still trigger to refresh the tree view

## [1.0.5] - 07/01/2024

### Fixed

- Avoids extension restarting when an unknown configuration changes

## [1.0.4] - 06/01/2024

### Added

- More invalid characters that crashes the game

## [1.0.3] - 06/01/2024

### Added

- Avoid unnecesary refresh calls when file system watcher creates an existing editor section

## [1.0.2] - 05/01/2024

### Fixed

- RPG Maker XP not skipping ignored script files

## [1.0.1] - 05/01/2024

### Changed

- Invalid characters shown on user input window

## [1.0.0] - 05/01/2024

### Added

- Initial release
