"""Drive the GTK desktop through X11 and read pixels already drawn on screen."""

import io
import json
import os
import re
import select
import signal
import subprocess
import sys
import time
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from urllib.request import Request, urlopen

import gi
from PIL import Image, ImageOps, ImageStat

gi.require_version("Atspi", "2.0")
gi.require_version("Gdk", "3.0")
gi.require_version("Gtk", "3.0")
from gi.repository import Atspi, Gdk, GdkPixbuf, GLib, Gtk


@dataclass(frozen=True)
class Rect:
    x: int
    y: int
    width: int
    height: int

    @classmethod
    def from_accessible(cls, accessible):
        extents = accessible.get_component_iface().get_extents(Atspi.CoordType.SCREEN)
        return cls(extents.x, extents.y, extents.width, extents.height)

    def inset(self, left, top, right, bottom):
        return Rect(self.x + left, self.y + top, self.width - left - right, self.height - top - bottom)


class Frame:
    def __init__(self, window):
        self.bounds = Rect.from_accessible(window)
        # Read the root framebuffer within the app's bounds. A WebView or DOM
        # snapshot can render a fresh frame and hide the regression in issue #9.
        pixbuf = Gdk.pixbuf_get_from_window(Gdk.get_default_root_window(), self.bounds.x, self.bounds.y,
                                          self.bounds.width, self.bounds.height)
        if pixbuf is None:
            raise RuntimeError("Could not read the X11 framebuffer at the test window")
        mode = "RGBA" if pixbuf.get_has_alpha() else "RGB"
        self.image = Image.frombytes(mode, (pixbuf.get_width(), pixbuf.get_height()), pixbuf.get_pixels(),
                                    "raw", mode, pixbuf.get_rowstride()).convert("RGB")

    def crop(self, bounds):
        x = bounds.x - self.bounds.x
        y = bounds.y - self.bounds.y
        right, bottom = x + bounds.width, y + bounds.height
        if not (0 <= x < right <= self.bounds.width and 0 <= y < bottom <= self.bounds.height):
            raise AssertionError(f"Target is outside the on-screen test window: {bounds}")
        scale_x = self.image.width / self.bounds.width
        scale_y = self.image.height / self.bounds.height
        return self.image.crop(tuple(map(round, (x * scale_x, y * scale_y, right * scale_x, bottom * scale_y))))


def command(*args):
    return subprocess.run(args, capture_output=True, text=True, check=True, timeout=5).stdout.strip()


def visible(accessible):
    accessible.clear_cache()
    state = accessible.get_state_set()
    return state.contains(Atspi.StateType.SHOWING) and state.contains(Atspi.StateType.VISIBLE)


def has_state(accessible, state):
    accessible.clear_cache()
    return accessible.get_state_set().contains(state)


def children(accessible):
    for index in range(accessible.get_child_count()):
        child = accessible.get_child_at_index(index)
        if child is not None:
            yield child


def descendants(accessible):
    for child in children(accessible):
        yield child
        yield from descendants(child)


def read_text(accessible):
    text = accessible.get_text_iface()
    return (Atspi.Text.get_text(text, 0, -1) or "") if text is not None else ""


def contains_text(text, expected):
    return re.sub(r"\s+", "", expected).casefold() in re.sub(r"\s+", "", text).casefold()


def read_pixels(image, language="eng", page_mode="7"):
    grey = ImageOps.grayscale(image)
    if ImageStat.Stat(grey).mean[0] < 128:
        grey = ImageOps.invert(grey)
    grey = ImageOps.autocontrast(grey).resize((grey.width * 3, grey.height * 3), Image.Resampling.LANCZOS)
    buffer = io.BytesIO()
    ImageOps.expand(grey, border=8, fill=255).save(buffer, format="PNG")
    return subprocess.run(["tesseract", "stdin", "stdout", "-l", language, "--psm", page_mode, "--dpi", "144"],
                          input=buffer.getvalue(), capture_output=True, check=True, timeout=15).stdout.decode().strip()


class Desktop:
    def __init__(self, process, output):
        self.process = process
        self.output = output
        self.window = self.wait_for("ENTRA X11 window", self.find_window)
        pid = self.window.get_process_id()
        window_id = self.wait_for("visible ENTRA X11 window ID", lambda: command(
            "xdotool", "search", "--onlyvisible", "--pid", str(pid), "--all", "--name", "^ENTRA$").splitlines()[0])
        command("xdotool", "windowraise", window_id, "windowfocus", "--sync", window_id)
        self.bounds = Rect.from_accessible(self.window)

    def wait_for(self, description, check, timeout=12):
        deadline = time.monotonic() + timeout
        last_error = None
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise RuntimeError(f"ENTRA exited with {self.process.returncode}. See desktop.log")
            try:
                result = check()
                if result:
                    return result
            except (GLib.Error, OSError, subprocess.CalledProcessError, IndexError) as error:
                last_error = error
            time.sleep(0.1)
        raise AssertionError(f"Timed out waiting for {description}") from last_error

    def find_window(self):
        for app in children(Atspi.get_desktop(0)):
            try:
                if os.getpgid(app.get_process_id()) != self.process.pid:
                    continue
            except ProcessLookupError:
                continue
            for node in children(app):
                if node.get_name() == "ENTRA" and visible(node):
                    return node
        return None

    def find(self, name, role, *, exact=True, root=None):
        for node in descendants(self.window if root is None else root):
            if node.get_role() != role:
                continue
            label = node.get_name()
            if (label == name if exact else label.startswith(name)) and visible(node):
                return node
        return None

    def control(self, name, role=Atspi.Role.PUSH_BUTTON, **options):
        return self.wait_for(f"AT-SPI {name}", lambda: self.find(name, role, **options))

    def click(self, control):
        bounds = Rect.from_accessible(control)
        x, y = bounds.x + bounds.width // 2, bounds.y + bounds.height // 2
        if not (bounds.width > 0 and bounds.height > 0 and self.bounds.x <= x < self.bounds.x + self.bounds.width
                and self.bounds.y <= y < self.bounds.y + self.bounds.height):
            raise AssertionError(f"Control is outside the test window: {control.get_name()} {bounds}")
        command("xdotool", "mousemove", str(x), str(y), "click", "1")

    def frame(self):
        frame = Frame(self.window)
        if frame.bounds != self.bounds:
            raise AssertionError(f"Window moved or resized during the paint check: {self.bounds} → {frame.bounds}")
        return frame

    def paint(self, name, bounds, matches, *, language="eng"):
        last_text = ""

        def check():
            nonlocal last_text
            frame = self.frame()
            crop = frame.crop(bounds)
            last_text = read_pixels(crop, language)
            crop.save(self.output / f"{name}-crop.png")
            if matches(last_text):
                frame.image.save(self.output / f"{name}.png")
                return frame
            return None

        try:
            return self.wait_for(f"{name} to be painted on screen", check, timeout=8)
        except AssertionError as error:
            raise AssertionError(f"{error}. Last OCR result: {last_text!r}") from error


def new_agent_paints(desktop):
    desktop.click(desktop.control("设置"))
    settings = desktop.control("设置", Atspi.Role.DIALOG)
    desktop.click(desktop.control("设备与配对", root=settings, exact=False))
    endpoint = "127.0.0.1:" + os.environ["ENTRA_DESKTOP_PORT"]
    desktop.wait_for("settings to show the isolated daemon", lambda: any(
        node.get_name() == endpoint for node in descendants(settings)))
    desktop.click(desktop.control("关闭", root=settings))
    desktop.wait_for("settings to close", lambda: not desktop.find("设置", Atspi.Role.DIALOG))

    create = desktop.control("新建")
    desktop.click(create)
    desktop.wait_for("AT-SPI create menu to open", lambda: has_state(create, Atspi.StateType.EXPANDED))
    desktop.click(desktop.control("新建助手"))
    name = desktop.control("助手名称", Atspi.Role.ENTRY, exact=False)
    bounds = Rect.from_accessible(name)
    crop_side = max(8, (bounds.width - 128) // 2)
    desktop.paint("01-empty-name", bounds.inset(8, 3, 8, 3), lambda text: contains_text(text, "名称"),
                  language="chi_sim")

    def has_focus_border(frame):
        field = Rect.from_accessible(name)
        edge = frame.crop(Rect(field.x + 16, field.y, field.width - 32, 3))
        blue_pixels = sum(green - red > 40 and blue - red > 80 for red, green, blue in edge.getdata())
        return blue_pixels >= edge.width // 2

    assert not has_focus_border(desktop.frame()), "The name border is already blue before focusing"

    desktop.click(name)
    desktop.wait_for("AT-SPI name field focus", lambda: has_state(name, Atspi.StateType.FOCUSED))

    def painted_focus():
        frame = desktop.frame()
        return frame if has_focus_border(frame) else None

    focus_frame = desktop.wait_for("blue focus border on the X11 framebuffer", painted_focus)
    value = Rect.from_accessible(name).inset(crop_side, 3, crop_side, 3)
    focus_frame.image.save(desktop.output / "02-focused-name.png")

    expected = "42"
    command("xdotool", "type", "--clearmodifiers", expected)
    desktop.wait_for("AT-SPI name value 42", lambda: read_text(name) == expected)

    def has_name(text):
        return re.sub(r"\D", "", text) == expected

    if has_name(read_pixels(focus_frame.crop(value))):
        raise AssertionError("The pre-input frame cannot verify that 42 was painted")
    before_menu = desktop.paint("03-painted-name", value, has_name)

    runtime = desktop.control("运行时和模型", exact=False)
    desktop.click(runtime)
    desktop.wait_for("AT-SPI runtime menu to open", lambda: has_state(runtime, Atspi.StateType.EXPANDED))
    codex = desktop.control("Codex", Atspi.Role.TOGGLE_BUTTON)
    desktop.click(codex)
    # Move the pointer off the runtime tab so its title tooltip cannot obscure "Codex Fast".
    command("xdotool", "mousemove", str(desktop.bounds.x + 4), str(desktop.bounds.y + 4))
    menu_label = Rect.from_accessible(desktop.control("Codex Fast", Atspi.Role.TOGGLE_BUTTON))

    def has_codex(text):
        return "codex" in re.sub(r"[^a-z]", "", text.lower())

    if has_codex(read_pixels(before_menu.crop(menu_label))):
        raise AssertionError("The closed frame cannot verify that the runtime menu was painted")
    open_frame = desktop.paint("04-runtime-menu-open", menu_label, has_codex)
    assert read_text(name) == expected, "Opening the runtime menu lost the typed name draft"
    def name_in_view(rect):
        heading = desktop.find("新建助手", Atspi.Role.HEADING)
        header = Rect.from_accessible(heading) if heading else None
        min_y = max(desktop.bounds.y, header.y + header.height) if header else desktop.bounds.y
        return (desktop.bounds.x <= rect.x
                and rect.x + rect.width <= desktop.bounds.x + desktop.bounds.width
                and min_y <= rect.y
                and rect.y + rect.height <= desktop.bounds.y + desktop.bounds.height)

    open_value = Rect.from_accessible(name).inset(crop_side, 3, crop_side, 3)

    if name_in_view(open_value):
        if not has_name(read_pixels(open_frame.crop(open_value))):
            raise AssertionError("The opened menu frame does not contain the typed name")

    desktop.click(runtime)
    desktop.wait_for("AT-SPI runtime menu to close", lambda: not has_state(runtime, Atspi.StateType.EXPANDED))
    desktop.paint("05-runtime-menu-closed", menu_label, lambda text: not has_codex(text))
    assert read_text(name) == expected, "Closing the runtime menu lost the typed name draft"
    closed_value = desktop.wait_for(
        "name field to return inside the test window",
        lambda: rect if name_in_view(rect := Rect.from_accessible(name).inset(crop_side, 3, crop_side, 3)) else None,
    )
    desktop.paint("05-name-after-menu", closed_value, has_name)

    if os.environ.get("ENTRA_TEST_RENDERER_EXIT") == "1":
        # Only terminate the renderer in this fixture's new process group.
        # A pidfd prevents the selected PID being reused by an unrelated process.
        def renderers():
            result = []
            for proc in Path("/proc").glob("[0-9]*"):
                try:
                    if os.getpgid(int(proc.name)) == desktop.process.pid and (proc / "exe").readlink().name == "WebKitWebProcess":
                        result.append(int(proc.name))
                except (OSError, ValueError):
                    continue
            return result

        pid, = renderers()
        fd = os.pidfd_open(pid)
        try:
            assert renderers() == [pid]
            signal.pidfd_send_signal(fd, signal.SIGTERM)
        finally:
            os.close(fd)
        desktop.wait_for("replacement WebKit process", lambda: any(other != pid for other in renderers()))
        desktop.wait_for("draft restored after renderer exit", lambda:
                         read_text(desktop.find("助手名称", Atspi.Role.ENTRY, exact=False)) == expected
                         if desktop.find("助手名称", Atspi.Role.ENTRY, exact=False) else False, timeout=30)
        desktop.frame().image.save(desktop.output / "06-recovered-draft.png")
        desktop.click(desktop.control("取消"))
        desktop.click(desktop.control("新建"))
        desktop.click(desktop.control("新建助手"))
        assert not read_text(desktop.control("助手名称", Atspi.Role.ENTRY, exact=False))


def remote_profile_paints(desktop, renamed):
    desktop.click(desktop.control("Mac 开发 Bot"))
    desktop.click(desktop.control("查看助手资料：Mac 开发 Bot"))
    details = desktop.control("助手资料", Atspi.Role.LANDMARK)
    desktop.click(desktop.control("修改助手名称", root=details))
    name = desktop.control("助手名称", Atspi.Role.ENTRY, root=details)
    desktop.wait_for("AT-SPI remote name field focus", lambda: has_state(name, Atspi.StateType.FOCUSED))
    command("xdotool", "key", "--clearmodifiers", "ctrl+a")
    command("xdotool", "type", "--clearmodifiers", renamed)
    desktop.wait_for("AT-SPI remote name value", lambda: read_text(name) == renamed)
    desktop.paint("01-name-draft", Rect.from_accessible(name).inset(6, 3, 6, 3),
                  lambda text: contains_text(text, renamed))

    attachments = desktop.control("附件", Atspi.Role.TOGGLE_BUTTON, root=details)
    info = desktop.control("信息", Atspi.Role.TOGGLE_BUTTON, root=details)
    avatar = desktop.control("编辑助手形象", root=details)

    def show_attachments(screenshot):
        desktop.click(attachments)

        def empty_attachments_bounds():
            for node in descendants(details):
                if node.get_role() == Atspi.Role.LIST_ITEM and read_text(node).strip() == "暂无附件" and visible(node):
                    return Rect.from_accessible(node)
            return None

        # Saving the name can replace the attachments row while AT-SPI is reading it.
        bounds = desktop.wait_for("AT-SPI empty attachments bounds", empty_attachments_bounds)
        desktop.paint(screenshot, bounds, lambda text: contains_text(text, "暂无附件"), language="chi_sim")

    show_attachments("02-attachments-after-rename")
    saved = desktop.control(renamed, Atspi.Role.HEADING, root=details)
    desktop.paint("03-name-saved", Rect.from_accessible(saved), lambda text: contains_text(text, renamed))
    desktop.click(info)
    desktop.click(avatar)
    desktop.wait_for("AT-SPI avatar editor to open", lambda: has_state(avatar, Atspi.StateType.EXPANDED))
    title = desktop.control("编辑助手形象", Atspi.Role.HEADING, root=details)
    desktop.wait_for("AT-SPI avatar title focus", lambda: has_state(title, Atspi.StateType.FOCUSED))
    title_bounds = Rect.from_accessible(title)

    def avatar_title(text):
        return contains_text(text, "编辑助手形象")

    desktop.paint("04-avatar-editor-open", title_bounds, avatar_title, language="chi_sim")
    desktop.click(desktop.control("关闭头像编辑", root=details))
    desktop.wait_for("AT-SPI avatar editor to close", lambda: not has_state(avatar, Atspi.StateType.EXPANDED))
    desktop.wait_for("AT-SPI focus to return to the avatar button", lambda: has_state(avatar, Atspi.StateType.FOCUSED))
    desktop.paint("05-avatar-editor-closed", title_bounds, lambda text: not avatar_title(text), language="chi_sim")
    show_attachments("06-attachments-after-avatar")


long_prompt = "\n".join(f"History position fixture {line}" for line in range(1, 33)) + "\nRequest approval now."


def clipboard_owner(kind):
    clipboard = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)
    if kind == "text":
        clipboard.set_text("Clipboard text across hosts", -1)
    elif kind == "undo":
        clipboard.set_text("中文测试", -1)
    elif kind == "long-prompt":
        clipboard.set_text(long_prompt, -1)
    else:
        image = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, False, 8, 32, 20)
        image.fill(0xF05090FF)
        clipboard.set_image(image)
    print("ready", flush=True)
    Gtk.main()


@contextmanager
def owned_clipboard(kind):
    # Keep servicing X11 clipboard requests while AT-SPI blocks on the WebView.
    child = subprocess.Popen([sys.executable, __file__, "clipboard-owner", kind], stdout=subprocess.PIPE, text=True)
    try:
        if not select.select([child.stdout], [], [], 10)[0] or child.stdout.readline().strip() != "ready":
            raise RuntimeError(f"Could not set up the {kind} clipboard")
        yield
    finally:
        if child.poll() is None:
            child.terminate()
        child.wait(timeout=5)
        child.stdout.close()


def clipboard_chat(desktop):
    desktop.click(desktop.control("Mac 开发 Bot"))
    desktop.click(desktop.control("preview.md"))
    desktop.click(desktop.control("源码", Atspi.Role.TOGGLE_BUTTON))
    desktop.control("自动换行", Atspi.Role.TOGGLE_BUTTON)
    desktop.click(desktop.control("展开至主工作区"))
    restore = desktop.control("还原分栏")
    desktop.frame().image.save(desktop.output / "markdown-expanded.png")
    desktop.click(restore)
    desktop.control("展开至主工作区")
    desktop.click(desktop.control("关闭预览"))
    desktop.wait_for("Markdown preview to close", lambda: not desktop.find("关闭预览", Atspi.Role.PUSH_BUTTON))
    editor = desktop.control("消息", Atspi.Role.ENTRY)
    desktop.click(editor)
    with owned_clipboard("text"):
        command("xdotool", "key", "--clearmodifiers", "ctrl+v")
        desktop.wait_for("the actual pasted plain text", lambda: read_text(editor) == "Clipboard text across hosts")
    with owned_clipboard("image"):
        command("xdotool", "key", "--clearmodifiers", "ctrl+v")
        attachment = desktop.control("移除附件 ", exact=False)
    assert read_text(editor) == "Clipboard text across hosts", "Image paste changed the text draft"
    filename = attachment.get_name().removeprefix("移除附件 ")
    desktop.frame().image.save(desktop.output / "01-pasted-image.png")
    def preview_image(screenshot, description):
        close = desktop.control("关闭预览")
        left_btn = Rect.from_accessible(desktop.control("缩小"))
        right_btn = Rect.from_accessible(desktop.control("顺时针旋转 90°"))
        close_bounds = Rect.from_accessible(close)
        top = close_bounds.y + close_bounds.height
        bottom = min(left_btn.y, right_btn.y)
        # Sample inside the right-pane image viewer, above the floating capsule bar.
        bounds = Rect(left_btn.x, top, (right_btn.x + right_btn.width) - left_btn.x, bottom - top)

        def image_drawn():
            frame = desktop.frame()
            sample = frame.crop(bounds)
            colors = sample.getcolors(sample.width * sample.height)
            return frame if (32 * 20, (240, 80, 144)) in colors else None

        desktop.wait_for(description, image_drawn).image.save(desktop.output / screenshot)
        desktop.click(close)
        desktop.wait_for("AT-SPI preview to close", lambda: not desktop.find("关闭预览", Atspi.Role.PUSH_BUTTON))

    desktop.click(desktop.control(f"预览 {filename}"))
    preview_image("02-draft-preview.png", "the draft image painted in WebKitGTK")
    desktop.control(f"移除附件 {filename}")
    desktop.click(desktop.control("发送"))
    desktop.click(desktop.control(filename))
    preview_image("03-remote-preview.png", "the remote image painted in WebKitGTK")
    desktop.control("发送")
    desktop.click(editor)
    with owned_clipboard("long-prompt"):
        command("xdotool", "key", "--clearmodifiers", "ctrl+v")
        desktop.wait_for("pasting the overflowing prompt", lambda: read_text(editor) == long_prompt)
    desktop.click(desktop.control("发送"))
    desktop.click(desktop.control("拒绝"))
    desktop.control("发送")

    wait_for_latest_reply(desktop, editor, "The workspace inspection was declined", "04-latest-remote-reply.png")


def usage_selection(desktop):
    desktop.click(desktop.control("设置"))
    settings = desktop.control("设置", Atspi.Role.DIALOG)
    desktop.click(desktop.control("用量", root=settings, exact=False))
    percent = desktop.wait_for("metered percentage", lambda: next((
        node for node in descendants(settings) if visible(node) and
        "33.3%" in (node.get_name(), read_text(node).strip())), None))
    rect = Rect.from_accessible(percent)
    x, y = rect.x + rect.width // 2, rect.y + rect.height // 2
    for start, end in [(rect.x, rect.x + rect.width), (x, x + 50)]:
        command("xdotool", "mousemove", str(start), str(y), "mousedown", "1",
                "mousemove", "--sync", str(end), str(y), "mouseup", "1")
        command("xdotool", "key", "ctrl+c")
    command("xdotool", "mousemove", str(x), str(y), "click", "1")
    desktop.click(desktop.control("按助手", Atspi.Role.TOGGLE_BUTTON, root=settings))
    desktop.frame().image.save(desktop.output / "usage-after-selection.png")
    desktop.click(desktop.control("关闭", root=settings))
    desktop.wait_for("window responds after selection", lambda: not desktop.find("设置", Atspi.Role.DIALOG))


def trace_load(desktop, bot, conversation_id):
    desktop.click(desktop.control(bot))
    base = f"http://127.0.0.1:{os.environ['ENTRA_DESKTOP_PORT']}/api/"
    chat = base + "conversations/" + conversation_id

    def prompt(**body):
        with urlopen(Request(chat + "/prompt", json.dumps(body).encode(),
                             {"Content-Type": "application/json"}), timeout=5) as response:
            return json.load(response)

    def named(label):
        return next((node for node in descendants(desktop.window)
                     if node.get_name() == label and visible(node)), None)

    def process_button():
        return next((node for node in reversed(list(descendants(desktop.window)))
                     if node.get_role() == Atspi.Role.PUSH_BUTTON and visible(node)
                     and (node.get_name() or "").startswith(("用时 ", "执行过程"))), None)

    def live_group():
        return next((node for node in descendants(desktop.window)
                     if node.get_role() == Atspi.Role.PUSH_BUTTON and visible(node)
                     and "Load 149" in (node.get_name() or "")), None)

    def live_step_visible():
        # Continuous history starts with Load 1 in the second group. The live group label is Load 149.
        return any(node.get_role() == Atspi.Role.PUSH_BUTTON
                   and ((name := node.get_name() or "") == "Load 1" or name.startswith("Load 1 "))
                   and visible(node) for node in descendants(desktop.window))

    def expanded_and_stable(trigger, streaming):
        # AT-SPI can publish EXPANDED before WebKit lays out the list and scrolls.
        previous = None

        def ready():
            nonlocal previous
            if not has_state(trigger, Atspi.StateType.EXPANDED) or (streaming and not live_step_visible()):
                previous = None
                return False
            bounds = Rect.from_accessible(trigger)
            stable = bounds == previous
            previous = bounds
            return stable

        desktop.wait_for("expanded process at a stable position", ready)

    def finished():
        with urlopen(chat + "/messages", timeout=3) as response:
            return any("Load finished" in row["content"] for row in json.load(response)["messages"])

    desktop.click(desktop.control("会话列表"))
    desktop.click(desktop.wait_for("workspace tab", lambda: named("Process workspace")))
    desktop.wait_for("initial reply", process_button)
    for phase in ("idle", "stream", "completed"):
        if phase == "stream":
            prompt(content="Fixture trace load")
            desktop.control("停止生成")
            desktop.wait_for("stream action", live_group, timeout=20)
        durations = []
        for index in range(20):
            if index % 5 == 0:
                print(f"Trace {phase}: cycle {index + 1}", flush=True)
            start = time.monotonic()
            picker = desktop.control("会话列表")
            desktop.click(picker)
            desktop.wait_for("full chat picker", lambda: named("搜索工作区"))
            command("xdotool", "key", "Escape")
            desktop.wait_for("picker dismissed", lambda: not has_state(picker, Atspi.StateType.EXPANDED) and not named("搜索工作区"))
            trigger = desktop.wait_for("process summary", live_group if phase == "stream" else process_button)
            desktop.click(trigger)
            expanded_and_stable(trigger, phase == "stream")
            if index == 0:
                desktop.frame().image.save(desktop.output / (phase + ".png"))
            if phase == "stream" and index == 19:
                # This case checks explicit collapse. trace-reader covers an open handoff.
                desktop.click(trigger)
                desktop.wait_for("user collapsed group", lambda: not live_step_visible())
                assert prompt(content="Finish", allowFollowUp=True)["delivery"] == "steered"
                desktop.wait_for("completed turn", finished, timeout=20)
                desktop.wait_for("process collapsed", lambda: not live_group() and process_button())
            else:
                desktop.click(trigger)
                desktop.wait_for("released steps", lambda: not has_state(trigger, Atspi.StateType.EXPANDED)
                                 and (phase != "stream" or not live_step_visible()))
            durations.append(time.monotonic() - start)
        print(f"Trace {phase}: {len(durations)} cycles, slowest {max(durations):.2f}s", flush=True)
    editor = desktop.control("消息", Atspi.Role.ENTRY)
    desktop.click(editor)
    command("xdotool", "type", "--clearmodifiers", "responsive")
    desktop.wait_for("editor accepts typing", lambda: "responsive" in read_text(editor))


def trace_reader(desktop, bot, conversation_id):
    chat = f"http://127.0.0.1:{os.environ['ENTRA_DESKTOP_PORT']}/api/conversations/{conversation_id}"

    def prompt(content):
        body = json.dumps({"content": content, "allowFollowUp": True}).encode()
        with urlopen(Request(chat + "/prompt", body, {"Content-Type": "application/json"}), timeout=5) as res:
            return json.load(res)

    def saved(text):
        with urlopen(chat + "/messages", timeout=3) as res:
            return any(row["role"] == "assistant" and text in row["content"] for row in json.load(res)["messages"])

    def selected():
        return next((node for node in descendants(desktop.window)
                     if node.get_role() == Atspi.Role.PUSH_BUTTON and visible(node)
                     and (node.get_name() or "").startswith("Reader A")
                     and "Reader B" not in node.get_name() and has_state(node, Atspi.StateType.EXPANDED)), None)

    desktop.wait_for("seeded reader", lambda: saved("Reader history"))
    desktop.click(desktop.control(bot))
    desktop.click(desktop.control("会话列表"))
    desktop.click(desktop.wait_for("reader workspace tab", lambda: next((node for node in descendants(desktop.window)
                       if node.get_name() == "Reader workspace" and visible(node)), None)))
    desktop.control("消息", Atspi.Role.ENTRY)
    prompt("Fixture trace reader")
    def reader_group():
        return next((node for node in descendants(desktop.window)
                     if node.get_role() == Atspi.Role.PUSH_BUTTON and visible(node)
                     and "Reader A" in (node.get_name() or "")
                     and "Reader B" in (node.get_name() or "")), None)

    def open_reader_group():
        node = reader_group()
        if node is None:
            return None
        if has_state(node, Atspi.StateType.EXPANDED):
            return node
        desktop.click(node)
        time.sleep(0.15)
        node = reader_group()
        return node if node is not None and has_state(node, Atspi.StateType.EXPANDED) else None

    desktop.wait_for("AT-SPI Reader A/B group expanded", open_reader_group)
    step_a = desktop.wait_for("AT-SPI Reader A step", lambda: next((node for node in descendants(desktop.window)
                              if node.get_role() == Atspi.Role.PUSH_BUTTON and visible(node)
                              and (node.get_name() or "").startswith("Reader A")
                              and "Reader B" not in (node.get_name() or "")), None))
    desktop.click(step_a)
    desktop.wait_for("live output", selected)
    bounds = desktop.bounds
    command("xdotool", "mousemove", str(bounds.x + bounds.width * 2 // 3), str(bounds.y + bounds.height // 2))
    y = Rect.from_accessible(selected()).y
    command("xdotool", "click", "4")
    positions = [y]
    until = time.monotonic() + 0.8
    while time.monotonic() < until:
        positions.append(Rect.from_accessible(desktop.wait_for("reader step", selected)).y)
        time.sleep(0.02)
    print("Upward wheel anchor samples", positions, flush=True)
    assert max(positions) > y and all(b >= a - 1 for a, b in zip(positions, positions[1:])), positions
    assert prompt("Finish").get("delivery") == "steered"
    desktop.wait_for("reader committed", lambda: saved("Reader finished"))
    desktop.control("发送")
    desktop.wait_for("saved detail", lambda: any(visible(node) and "Reader detail" in
                     (node.get_name() or read_text(node)) for node in descendants(desktop.window)))
    after = Rect.from_accessible(desktop.wait_for("same tool expanded", selected)).y
    assert abs(after - positions[-1]) <= 1, (positions[-1], after)
    desktop.frame().image.save(desktop.output / "saved-reader.png")


def draft_undo(desktop, bot):
    def keys(*names):
        command("xdotool", "key", "--clearmodifiers", "--delay", "55", *names)

    desktop.click(desktop.control(bot))
    for label in ("消息", "群聊消息"):
        if label == "群聊消息":
            desktop.click(desktop.control("Linux Scroll Room"))
            desktop.click(desktop.control("知道了"))
        editor = desktop.control(label, Atspi.Role.ENTRY)
        desktop.click(editor)

        def check(expected):
            desktop.wait_for(f"{label} focused with {expected!r}", lambda:
                             has_state(editor, Atspi.StateType.FOCUSED) and read_text(editor) == expected)

        for text in ("abcd", "中文测试"):
            for sequence, after in [
                (["BackSpace"], text[:-1]),
                (["Home", "Delete"], text[1:]),
                (["shift+Left", "shift+Left", "BackSpace"], text[:2]),
                (["BackSpace"] * 3, text[:1]),
                (["ctrl+a", "Delete"], ""),
            ]:
                if text == "abcd":
                    command("xdotool", "type", "--clearmodifiers", "--delay", "45", text)
                else:
                    with owned_clipboard("undo"):
                        keys("ctrl+v")
                        check(text)
                check(text)
                keys(*sequence)
                check(after)
                for _ in range(3 if len(after) == 1 else 1):
                    previous = read_text(editor)
                    keys("ctrl+z")
                    desktop.wait_for("undo input", lambda: read_text(editor) != previous)
                    if read_text(editor) == text:
                        break
                check(text)
                keys("ctrl+a", "Delete")
                check("")
        desktop.frame().image.save(desktop.output / f"{label}-undo.png")


def local_stream_scroll(desktop, bot, conversation_id, channel_id):
    desktop.click(desktop.control(bot))
    editor = desktop.control("消息", Atspi.Role.ENTRY)
    messages_url = f"http://127.0.0.1:{os.environ['ENTRA_DESKTOP_PORT']}/api/conversations/{conversation_id}/messages"

    def saved_reply(phrase):
        with urlopen(messages_url, timeout=2) as response:
            return any(message["role"] == "assistant" and phrase in message["content"]
                       for message in json.load(response)["messages"])

    desktop.wait_for("local history to be committed", lambda: saved_reply("History seeded"))
    wait_for_latest_reply(desktop, editor, "History seeded", "01-local-history.png")

    def type_request(content):
        desktop.click(editor)
        desktop.wait_for("empty composer before input", lambda: not read_text(editor).strip())
        command("xdotool", "type", "--clearmodifiers", "--delay", "35", content)
        desktop.wait_for("complete scroll request in composer", lambda: read_text(editor).strip() == content)

    type_request("Fixture long streamed reply")
    desktop.click(desktop.control("发送"))
    desktop.control("停止生成")
    final_phrase = "Final local scroll marker"
    # Keep downward wheel input active during Markdown growth and the final DOM swap.
    bounds = desktop.bounds
    command("xdotool", "mousemove", str(bounds.x + bounds.width * 2 // 3),
            str(bounds.y + bounds.height // 2), "click", "--repeat", "50", "--delay", "45", "5")
    desktop.wait_for("the streamed local reply to be committed", lambda: saved_reply(final_phrase))
    desktop.control("发送")
    wait_for_latest_reply(desktop, editor, final_phrase, "02-latest-local-reply.png")
    type_request("Fixture scroll approval")
    desktop.click(desktop.control("发送"))
    desktop.click(desktop.control("批准"))
    approved_phrase = "Final approval scroll marker"
    desktop.wait_for("the approved reply to be committed", lambda: saved_reply(approved_phrase))
    wait_for_latest_reply(desktop, editor, approved_phrase, "03-latest-approved-reply.png")

    desktop.click(desktop.control("Linux Scroll Room"))
    desktop.click(desktop.control("知道了"))
    composer = desktop.control("群聊消息", Atspi.Role.ENTRY)
    room_url = f"http://127.0.0.1:{os.environ['ENTRA_DESKTOP_PORT']}/api/channels/{channel_id}"

    def send_group(content):
        data = json.dumps({"content": content, "broadcast": True}).encode()
        with urlopen(Request(room_url + "/messages", data=data, headers={"Content-Type": "application/json"}), timeout=5):
            pass

    def group_marker(count):
        with urlopen(room_url, timeout=2) as response:
            room = json.load(response)
        if not room["pending"] and len(room["messages"]) == count:
            return room["messages"][-1]["content"].splitlines()[-1]

    send_group("Older group history.\n" * 65)
    initial = desktop.wait_for("group history", lambda: group_marker(3))
    wait_for_latest_reply(desktop, composer, initial, "04-group-history.png")
    send_group("Fixture group scroll")
    latest = desktop.wait_for("both group replies", lambda: group_marker(6))
    assert latest.startswith("Final group marker")
    wait_for_latest_reply(desktop, composer, latest, "05-latest-group-reply.png")


def wait_for_latest_reply(desktop, editor, final_phrase, screenshot):
    last_painted = ""
    visible_since = None

    def final_reply_is_visible():
        nonlocal last_painted
        composer = Rect.from_accessible(editor)
        for node in descendants(desktop.window):
            if not visible(node) or not any(contains_text(value, final_phrase) for value in (node.get_name(), read_text(node))):
                continue
            bounds = Rect.from_accessible(node)
            if bounds.height > 0 and desktop.bounds.y + 60 < bounds.y < bounds.y + bounds.height <= composer.y:
                return True
        frame = desktop.frame()
        body = frame.bounds.inset(261, 75, 12, frame.bounds.y + frame.bounds.height - composer.y)
        last_painted = read_pixels(frame.crop(body), page_mode="6")
        return contains_text(last_painted, final_phrase)

    def final_reply_stays_visible():
        nonlocal visible_since
        if not final_reply_is_visible():
            visible_since = None
            return False
        now = time.monotonic()
        if visible_since is None:
            visible_since = now
        return now - visible_since >= 0.35

    try:
        desktop.wait_for("the newest saved reply to stay in the viewport", final_reply_stays_visible)
    except AssertionError as error:
        raise AssertionError(f"{error}. Last text painted in the transcript: {last_painted[-600:]!r}") from error
    desktop.frame().image.save(desktop.output / screenshot)


def main():
    case, binary, directory, *args = sys.argv[1:]
    test = {"draft-undo": draft_undo, "new-agent": new_agent_paints, "remote-profile": remote_profile_paints, "clipboard-chat": clipboard_chat,
            "trace-load": trace_load, "trace-reader": trace_reader, "local-stream-scroll": local_stream_scroll, "usage-selection": usage_selection}[case]
    output = Path(directory)
    Gdk.init([])
    Atspi.init()
    print(f"WebKitGTK X11 test, WEBKIT_DISABLE_DMABUF_RENDERER={os.getenv('WEBKIT_DISABLE_DMABUF_RENDERER', 'unset')}", flush=True)
    with (output / "desktop.log").open("w") as log:
        process = subprocess.Popen([binary], stdout=log, stderr=log, start_new_session=True)
        desktop = None
        try:
            desktop = Desktop(process, output)
            test(desktop, *args)
            print(f"PASS {case}: X11 clicks, accessibility state and screen pixels. Screenshots in {output}", flush=True)
        except Exception:
            if desktop is not None:
                try:
                    Frame(desktop.window).image.save(output / "failure.png")
                except (GLib.Error, RuntimeError) as error:
                    print(f"Could not save the failure screenshot: {error}", file=sys.stderr)
            raise
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()


if __name__ == "__main__":
    if sys.argv[1] == "clipboard-owner":
        clipboard_owner(sys.argv[2])
    else:
        main()
