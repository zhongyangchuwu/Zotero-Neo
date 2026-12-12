import { describe, expect, it } from 'vitest';
import { textAdmissionFixture } from '../fixtures/reader-text-admission';
import { leaseReaderPresentation } from '../../src/toolkit/reader/presentation';
import { projectReadingViewport } from '../../src/toolkit/reader/reading-text';
import { computeSelectionPosition } from '../../src/toolkit/reader/selection-geometry';
import {
  beginReaderTextSelection,
  leaseReaderTextAdmission,
  readerSelectionText,
  readerTextNodeAllowed,
} from '../../src/toolkit/reader/text-admission';

describe('Reader text source ownership', () => {
  it('remaps a repainted Reading Mode block without treating its old nodes as current', () => {
    const t = textAdmissionFixture(true);
    const old = t.nodes[1]!;
    const repaint = { ...old, data: 'TABLE' };
    const release = leaseReaderPresentation(
      t.window,
      {
        getAnnotationFromRange: (range) => ({
          position: {
            pageIndex: range.startContainer === repaint ? 1 : 0,
            rects: [[10, 20, 30, 40]],
          },
          sortIndex: 'native-sort',
          pageLabel: '1',
        }),
      },
      () => true,
    );
    try {
      const before = projectReadingViewport(t.window)!;
      expect(before.pages).toEqual([0]);
      Reflect.set(old, 'isConnected', false);
      t.nodes[1] = repaint;
      Reflect.set(t.elements[1]!, 'firstChild', repaint);

      expect(before.isCurrent()).toBe(false);
      expect(projectReadingViewport(t.window, before)?.pages).toEqual([0, 1]);
    } finally {
      release();
    }
  });

  it('maps text to its own PDF page even when another rendered page overlaps it', () => {
    const t = textAdmissionFixture();
    const source = t.elements[0]!.closest<HTMLElement>('.page[data-page-number]')!;
    source.dataset.pageNumber = '2';
    Reflect.set(source, 'getBoundingClientRect', () => ({ left: 2, top: 0, bottom: 800 }));
    const overlapping = {
      dataset: { pageNumber: '1' },
      getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 800 }),
    };
    Reflect.set(t.document, 'querySelectorAll', () => [overlapping, source]);
    const viewer = Reflect.get(t.window, 'PDFViewerApplication').pdfViewer;
    viewer._pages.push(viewer._pages[0]);

    expect(computeSelectionPosition(t.window, t.selection)).toEqual({
      position: JSON.stringify({
        pageIndex: 1,
        rects: [
          [8, 780, 48, 790],
          [98, 770, 148, 780],
          [8, 760, 48, 770],
        ],
      }),
      sortIndex: '00001|000000|00010',
      pageLabel: '2',
    });
  });

  it('does not return a partial copy if the body lease changes during classification', () => {
    const t = textAdmissionFixture();
    let replace = false;
    let stopNew: (() => void) | undefined;
    const stop = leaseReaderTextAdmission(
      t.window,
      ({ rect }) => {
        if (replace && rect?.[0] === 100)
          stopNew = leaseReaderTextAdmission(
            t.window,
            () => true,
            () => true,
          );
        return rect?.[0] !== 100;
      },
      () => true,
    );
    const end = beginReaderTextSelection(t.window, t.nodes[0]!)!;
    try {
      replace = true;
      expect(readerSelectionText(t.window, t.selection)).toBe('');
    } finally {
      end();
      stop();
      stopNew?.();
    }
  });

  it('preserves a replacement marker when an excluded span is visited again before disposal', () => {
    const t = textAdmissionFixture();
    const name = 'data-zv-text-excluded';
    const stop = leaseReaderTextAdmission(
      t.window,
      ({ rect }) => rect?.[0] !== 100,
      () => true,
    );
    readerTextNodeAllowed(t.window, t.nodes[1]!);
    t.elements[1]!.setAttribute(name, 'replacement');
    readerTextNodeAllowed(t.window, t.nodes[1]!);
    stop();
    expect(t.elements[1]!.getAttribute(name)).toBe('replacement');
  });

  it('rejects the entire annotation when a later native text fragment has malformed coordinates', () => {
    const t = textAdmissionFixture(true);
    const stop = leaseReaderTextAdmission(
      t.window,
      ({ sourceBlockId }) => sourceBlockId !== 'native:1',
      () => true,
    );
    const end = beginReaderTextSelection(t.window, t.nodes[0]!)!;
    const unlease = leaseReaderPresentation(
      t.window,
      {
        getAnnotationFromRange: (range) => ({
          position: {
            pageIndex: 0,
            rects: [[10, 20, range.startContainer === t.nodes[0] ? 30 : Number.NaN, 40]],
          },
          sortIndex: '00000|00001|00010',
          pageLabel: 'i',
        }),
      },
      () => true,
    );
    try {
      expect(computeSelectionPosition(t.window, t.selection)).toEqual({
        position: null,
        pageLabel: 'i',
        failure: 'invalid-geometry',
      });
    } finally {
      unlease();
      end();
      stop();
    }
  });
});
