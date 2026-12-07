"use client";

import { Fragment, type ReactNode } from "react";

import { isDesktopRuntime, openExternalUrl } from "@/lib/desktop";
import {
  parseRichText,
  parseTimeSegments,
  type RichInline,
  type RichItem,
  type RichNode,
  type TimeChip,
} from "@/lib/rich-text";

function chipTargetMs(chip: TimeChip): number {
  return chip.kind === "range" ? chip.startMs : chip.timeMs;
}

type TimeLinkCtx = {
  analysisRef?: string | null;
  anchorRefs?: Iterator<string>;
  onOpenVideo?: (analysisRef: string, timeMs?: number) => void;
};

function renderSegments(
  segments: RichInline[],
  ctx: TimeLinkCtx,
  keyPrefix: string,
  tail?: ReactNode,
): ReactNode[] {
  const out: ReactNode[] = [];
  segments.forEach((segment, segIndex) => {
    const pieces = parseTimeSegments(segment.text).map((piece, pieceIndex) => {
      const pieceKey = `${keyPrefix}-${segIndex}-${pieceIndex}`;
      const chip = piece.chip;
      if (!chip) return <Fragment key={pieceKey}>{piece.text}</Fragment>;
      const analysisRef = ctx.anchorRefs?.next().value ?? ctx.analysisRef;
      if (analysisRef && ctx.onOpenVideo) {
        return (
          <button
            className="task6-time-link"
            key={pieceKey}
            onClick={() => ctx.onOpenVideo?.(analysisRef, chipTargetMs(chip))}
            type="button"
          >
            {chip.label}
          </button>
        );
      }
      return <span className="task6-time-link task6-time-link--static" key={pieceKey}>{chip.label}</span>;
    });
    if (segment.bold) {
      out.push(
        <strong className="task7-rich-bold" key={`${keyPrefix}-${segIndex}`}>{pieces}</strong>,
      );
    } else if (segment.link) {
      const linkHref = segment.link;
      out.push(
        <a
          className="task7-link"
          key={`${keyPrefix}-${segIndex}`}
          href={linkHref}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(event) => {
            if (isDesktopRuntime()) {
              event.preventDefault();
              void openExternalUrl(linkHref);
            }
          }}
        >
          {pieces}
        </a>,
      );
    } else {
      out.push(...pieces);
    }
  });
  if (tail) out.push(<Fragment key={`${keyPrefix}-tail`}>{tail}</Fragment>);
  return out;
}

function renderListItem(item: RichItem, ctx: TimeLinkCtx, keyPrefix: string, tail?: ReactNode): ReactNode {
  const tailForSegments = item.children.length === 0 ? tail : undefined;
  const parentContent = renderSegments(item.segments, ctx, `${keyPrefix}-s`, tailForSegments);
  const childBlocks = item.children.map((child, index) =>
    renderNode(child, ctx, `${keyPrefix}-c${index}`, index === item.children.length - 1 ? tail : undefined),
  );
  return (
    <>
      {parentContent}
      {childBlocks}
    </>
  );
}

function renderNode(node: RichNode, ctx: TimeLinkCtx, key: string, tail?: ReactNode): ReactNode {
  switch (node.kind) {
    case "paragraph":
      return <p key={key}>{renderSegments(node.segments, ctx, `${key}-p`, tail)}</p>;
    case "list": {
      const Tag = node.ordered ? "ol" : "ul";
      return (
        <Tag key={key}>
          {node.items.map((item, index) => (
            <li key={`${key}-i${index}`}>
              {renderListItem(item, ctx, `${key}-i${index}`, index === node.items.length - 1 ? tail : undefined)}
            </li>
          ))}
        </Tag>
      );
    }
    case "blockquote":
      return (
        <blockquote className="task7-rich-quote" key={key}>
          {node.children.map((child, index) => renderNode(child, ctx, `${key}-q${index}`))}
        </blockquote>
      );
    case "table": {
      const numericAttr = (column: number): { "data-num"?: "true" } =>
        node.numericCols[column] ? { "data-num": "true" } : {};
      return (
        <div className="task7-rich-table-scroll" key={key}>
          <table>
            {node.header ? (
              <thead>
                <tr>
                  {node.header.map((cell, c) => (
                    <th {...numericAttr(c)} key={c} scope="col">{renderSegments(cell, ctx, `${key}-h${c}`)}</th>
                  ))}
                </tr>
              </thead>
            ) : null}
            <tbody>
              {node.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td {...numericAttr(c)} key={c}>{renderSegments(cell, ctx, `${key}-r${r}c${c}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
  }
}

export function CoachMessageText({
  text,
  analysisRef,
  analysisRefsByAnchor,
  onOpenVideo,
  tail,
}: {
  text: string;
  analysisRef?: string | null;
  analysisRefsByAnchor?: ReadonlyArray<string>;
  onOpenVideo?: (analysisRef: string, timeMs?: number) => void;
  tail?: ReactNode;
}): ReactNode {
  return renderCoachMessageBody(text, { analysisRef, anchorRefs: analysisRefsByAnchor?.values(), onOpenVideo }, tail);
}

export function renderCoachMessageBody(text: string, ctx: TimeLinkCtx, tail?: ReactNode, key?: string): ReactNode {
  const blocks = parseRichText(text);
  return (
    <div className="task7-rich" key={key}>
      {blocks.map((node, index) => renderNode(node, ctx, `b${index}`, index === blocks.length - 1 ? tail : undefined))}
    </div>
  );
}
