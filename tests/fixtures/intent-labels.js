'use strict';
/* Labelled fixtures for intent classification.
   Each entry: { text, expectedIntent, confidenceFloor? }
   These represent ground-truth labels for accuracy measurement.
   They are consumed by tests/intent.js to verify the classify path
   and to seed telemetry accuracy calculations. */

const FIXTURES = [
  // create-event
  { text: 'Lunch with Sam tomorrow 12:30pm for 1h', intent: 'create-event', conf: 0.95 },
  { text: 'Dentist aug 30 2-3pm at Elm Clinic', intent: 'create-event', conf: 0.95 },
  { text: 'Team standup every weekday 9:15am #work', intent: 'recurring-event', conf: 0.95 },
  { text: 'Flight to NYC 9/3 6:00-9:30am note bring headphones', intent: 'create-event', conf: 0.9 },
  { text: 'Retrospective every 2 weeks friday 4pm', intent: 'recurring-event', conf: 0.9 },

  // update-event
  { text: 'Change my dentist to 3pm', intent: 'update-event', conf: 0.9 },
  { text: 'Move maths to Thursday', intent: 'update-event', conf: 0.85 },
  { text: 'Reschedule the team meeting to 2pm', intent: 'update-event', conf: 0.85 },
  { text: 'Move gym session tomorrow to 6am', intent: 'update-event', conf: 0.9 },

  // delete-event
  { text: 'Cancel the team meeting', intent: 'delete-event', conf: 0.95 },
  { text: 'Delete the dentist appointment', intent: 'delete-event', conf: 0.95 },
  { text: 'Remove the retrospective', intent: 'delete-event', conf: 0.9 },

  // query-calendar
  { text: 'What am I doing Friday afternoon?', intent: 'query-calendar', conf: 0.85 },
  { text: 'What do I have on tomorrow?', intent: 'query-calendar', conf: 0.85 },
  { text: 'Show me my schedule for next Monday', intent: 'query-calendar', conf: 0.8 },

  // find-time
  { text: 'Find me 90 minutes for physics before Thursday', intent: 'find-time', conf: 0.85 },
  { text: 'Find time for a 2-hour bike ride this weekend', intent: 'find-time', conf: 0.8 },
  { text: 'When can I do chemistry for 1 hour?', intent: 'find-time', conf: 0.8 },

  // plan-work
  { text: 'Plan my day', intent: 'plan-work', conf: 0.95 },
  { text: 'Plan my week', intent: 'plan-work', conf: 0.95 },

  // create-task
  { text: 'task: Draft the proposal by Friday', intent: 'create-task', conf: 0.95 },
  { text: 'todo: Buy groceries for tomorrow', intent: 'create-task', conf: 0.95 },
  { text: 'task: Finish homework 2h high priority', intent: 'create-task', conf: 0.9 },

  // reschedule
  { text: "I didn't finish - where should the rest go?", intent: 'reschedule', conf: 0.85 },
  { text: 'Move remaining physics blocks to tomorrow', intent: 'reschedule', conf: 0.8 },

  // availability
  { text: 'When am I free tomorrow?', intent: 'availability', conf: 0.9 },
  { text: 'Am I free this weekend?', intent: 'availability', conf: 0.8 },

  // other (low confidence / unclassifiable)
  { text: 'Set theme to dark', intent: 'other', conf: 0.1 },
  { text: 'What is the weather?', intent: 'other', conf: 0.05 },
  { text: 'Play some music', intent: 'other', conf: 0.1 },
  { text: 'Hi there, how are you?', intent: 'other', conf: 0.05 }
];

module.exports = { FIXTURES };
