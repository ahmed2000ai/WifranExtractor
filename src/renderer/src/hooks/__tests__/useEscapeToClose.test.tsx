/**
 * @vitest-environment jsdom
 */
import { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { useEscapeToClose } from '../useEscapeToClose';

function DemoOfferInspectionDialog({
  initiallyOpen = true,
  disabled = false
}: {
  initiallyOpen?: boolean;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const [nestedOpen, setNestedOpen] = useState(false);

  useEscapeToClose(open, () => setOpen(false), { disabled });
  useEscapeToClose(nestedOpen, () => setNestedOpen(false));

  return (
    <div>
      {open ? (
        <div role="dialog" aria-label="Offer Inspection">
          <h3>Offer Inspection</h3>
          <button type="button" onClick={() => setOpen(false)}>
            ✕
          </button>
          <button type="button" onClick={() => setNestedOpen(true)}>
            Open Nested
          </button>
        </div>
      ) : (
        <span>Closed</span>
      )}
      {nestedOpen && (
        <div role="dialog" aria-label="Confirm Action">
          <h3>Confirm Action</h3>
        </div>
      )}
    </div>
  );
}

describe('useEscapeToClose', () => {
  it('closes the Offer Inspection dialog when pressing Escape', () => {
    render(<DemoOfferInspectionDialog />);
    expect(screen.getByText('Offer Inspection')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Enter' });
    expect(screen.getByText('Offer Inspection')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText('Offer Inspection')).not.toBeInTheDocument();
    expect(screen.getByText('Closed')).toBeInTheDocument();
  });

  it('closes only the topmost stacked dialog on Escape, then the parent on the next Escape', () => {
    render(<DemoOfferInspectionDialog />);
    fireEvent.click(screen.getByText('Open Nested'));
    expect(screen.getByText('Confirm Action')).toBeInTheDocument();
    expect(screen.getByText('Offer Inspection')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText('Confirm Action')).not.toBeInTheDocument();
    expect(screen.getByText('Offer Inspection')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText('Offer Inspection')).not.toBeInTheDocument();
  });

  it('does not close when disabled', () => {
    const onClose = vi.fn();
    function DisabledDialog() {
      useEscapeToClose(true, onClose, { disabled: true });
      return <div>Locked</div>;
    }
    render(<DisabledDialog />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });
});
