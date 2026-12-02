"""Deterministic extraction of bounded, harness-neutral task state."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field

from modelmux.types import (
    HISTORY_CHARS,
    INSTRUCTIONS_CHARS,
    LATEST_USER_CHARS,
    MAX_HISTORY_RECORDS,
    MAX_INPUT_RECORD_CHARS,
    MAX_INSTRUCTION_RECORDS,
    MAX_SOURCE_CHARS,
    MAX_TOOL_NAMES,
    MAX_TOOL_RECORDS,
    TOOLS_CHARS,
    BoundedText,
    Identifier,
    NonNegativeInt,
    TaskState,
)

MAX_TASK_INPUT_MESSAGES = 1024
MAX_TASK_INPUT_INSTRUCTIONS = 256
MAX_TASK_INPUT_TOOLS = 256

_TRUNCATION_MARKER = "\n[...truncated...]\n"
_USER_ROLE = "user"

_STRICT = ConfigDict(extra="forbid", frozen=True)


class MessageRecord(BaseModel):
    """One caller-supplied message or instruction block."""

    model_config = _STRICT

    role: Identifier
    text: Annotated[str, Field(max_length=MAX_INPUT_RECORD_CHARS)]


class ToolRecord(BaseModel):
    """One caller-supplied tool description or schema excerpt."""

    model_config = _STRICT

    name: Identifier
    text: Annotated[str, Field(max_length=MAX_INPUT_RECORD_CHARS)]


class TaskInput(BaseModel):
    """Harness-neutral records for extraction by the core.

    A caller may send these records instead of an already-extracted TaskState.
    Upstream omission counts describe records the caller did not send; they are
    folded into the extraction's omission flags so the economy veto cannot
    treat a partial window as complete. The measured counts in the resulting
    state describe the supplied records, not the unsent ones.
    """

    model_config = _STRICT

    messages: Annotated[
        tuple[MessageRecord, ...], Field(max_length=MAX_TASK_INPUT_MESSAGES)
    ] = ()
    instructions: Annotated[
        tuple[MessageRecord, ...], Field(max_length=MAX_TASK_INPUT_INSTRUCTIONS)
    ] = ()
    tools: Annotated[
        tuple[ToolRecord, ...], Field(max_length=MAX_TASK_INPUT_TOOLS)
    ] = ()
    messages_omitted: NonNegativeInt = 0
    instructions_omitted: NonNegativeInt = 0
    tools_omitted: NonNegativeInt = 0

    def to_task_state(self) -> TaskState:
        return extract_task_state(
            self.messages,
            instructions=self.instructions,
            tools=self.tools,
            messages_omitted=self.messages_omitted,
            instructions_omitted=self.instructions_omitted,
            tools_omitted=self.tools_omitted,
        )


def extract_task_state(
    messages: Sequence[MessageRecord],
    *,
    instructions: Sequence[MessageRecord] = (),
    tools: Sequence[ToolRecord] = (),
    messages_omitted: int = 0,
    instructions_omitted: int = 0,
    tools_omitted: int = 0,
) -> TaskState:
    """Build a bounded judge view without altering the supplied records.

    The latest message with role ``user`` becomes ``latest_user``; everything
    before it is the prior history. Categories are bounded independently and
    blocks that do not fit are truncated or omitted with explicit counts.
    ``*_omitted`` parameters count records the caller did not supply.
    """
    latest_index = _latest_user_index(messages)
    if latest_index is None:
        latest_user = None
        history_records = [(message.role, message.text) for message in messages]
    else:
        source, text = messages[latest_index].role, messages[latest_index].text
        label, label_truncated = _label(source)
        bounded, omitted_chars = _truncate(text, LATEST_USER_CHARS)
        latest_user = BoundedText(
            source=label,
            source_truncated=label_truncated,
            text=bounded,
            truncated=omitted_chars > 0,
            omitted_chars=omitted_chars,
        )
        history_records = [
            (message.role, message.text) for message in messages[:latest_index]
        ]

    history, history_blocks_omitted = _select(
        history_records,
        HISTORY_CHARS,
        limit=MAX_HISTORY_RECORDS,
        newest_first=True,
    )
    instruction_blocks, instruction_blocks_omitted = _select(
        [(item.role, item.text) for item in instructions],
        INSTRUCTIONS_CHARS,
        limit=MAX_INSTRUCTION_RECORDS,
    )
    tool_blocks, tool_blocks_omitted = _select(
        [(item.name, item.text) for item in tools],
        TOOLS_CHARS,
        limit=MAX_TOOL_RECORDS,
    )

    provided_text = [message.text for message in messages]
    provided_text.extend(item.text for item in instructions)
    provided_text.extend(item.text for item in tools)
    retained_names = [_label(item.name) for item in tools[:MAX_TOOL_NAMES]]
    tool_names = tuple(label for label, _ in retained_names)
    tool_names_truncated = sum(1 for _, truncated in retained_names if truncated)

    return TaskState(
        latest_user=latest_user,
        instructions=instruction_blocks,
        history=history,
        tool_excerpts=tool_blocks,
        instructions_omitted=instructions_omitted + instruction_blocks_omitted,
        history_omitted=messages_omitted + history_blocks_omitted,
        tools_omitted=tools_omitted + tool_blocks_omitted,
        message_count=len(messages),
        input_bytes=sum(len(text.encode("utf-8")) for text in provided_text),
        tool_count=len(tools),
        tool_names=tool_names,
        tool_names_omitted=len(tools) - len(tool_names),
        tool_names_truncated=tool_names_truncated,
    )


def _latest_user_index(messages: Sequence[MessageRecord]) -> int | None:
    for index in range(len(messages) - 1, -1, -1):
        if messages[index].role == _USER_ROLE:
            return index
    return None


def _label(source: str) -> tuple[str, bool]:
    return source[:MAX_SOURCE_CHARS], len(source) > MAX_SOURCE_CHARS


def _truncate(text: str, cap: int) -> tuple[str, int]:
    if len(text) <= cap:
        return text, 0
    available = cap - len(_TRUNCATION_MARKER)
    head = available // 2
    tail = available - head
    return text[:head] + _TRUNCATION_MARKER + text[len(text) - tail :], len(
        text
    ) - available


def _select(
    blocks: Sequence[tuple[str, str]],
    budget: int,
    *,
    limit: int,
    newest_first: bool = False,
) -> tuple[tuple[BoundedText, ...], int]:
    ordered = reversed(blocks) if newest_first else blocks
    selected: list[BoundedText] = []
    remaining = budget
    omitted = 0
    for source, text in ordered:
        if len(selected) >= limit:
            omitted += 1
            continue
        label, label_truncated = _label(source)
        if len(text) <= remaining:
            selected.append(
                BoundedText(
                    source=label,
                    source_truncated=label_truncated,
                    text=text,
                    truncated=False,
                    omitted_chars=0,
                )
            )
            remaining -= len(text)
        elif remaining >= len(_TRUNCATION_MARKER):
            bounded, omitted_chars = _truncate(text, remaining)
            selected.append(
                BoundedText(
                    source=label,
                    source_truncated=label_truncated,
                    text=bounded,
                    truncated=True,
                    omitted_chars=omitted_chars,
                )
            )
            remaining = 0
        else:
            omitted += 1
    if newest_first:
        selected.reverse()
    return tuple(selected), omitted
