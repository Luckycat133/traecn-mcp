'use strict';

/** A task event ID is an ordered, safe integer cursor, not an arbitrary token. */
function eventSequence(eventId) {
  const match = typeof eventId === 'string' && eventId.match(/^evt_([1-9]\d*)$/);
  const value = match ? Number(match[1]) : 0;
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function eventCursor(sequence) {
  return Number.isSafeInteger(sequence) && sequence > 0 ? `evt_${sequence}` : null;
}

module.exports = { eventSequence, eventCursor };
