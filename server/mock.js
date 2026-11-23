// Canned reply used when ANTHROPIC_API_KEY is not set, so the UI can be developed without spending tokens.
const MOCK_TRIP = {
  destination: 'Paris, France', lat: 48.8566, lng: 2.3522, currency: 'USD', budget: 1250, travelers: 1,
  days: [
    { day: 1, title: 'Arrival and the Seine', items: [
      { time: '14:00', title: 'Check in at Hôtel du Petit Moulin', place: 'Hôtel du Petit Moulin', note: 'Marais location keeps most day-one sights walkable.', category: 'stay', cost: 180, lat: 48.8625, lng: 2.3640 },
      { time: '16:00', title: 'Place des Vosges', place: 'Place des Vosges', note: 'Grab a bench under the arcades; free and quiet before dinner.', category: 'sight', cost: 0, lat: 48.8556, lng: 2.3655 },
      { time: '19:30', title: 'Bateaux Parisiens Seine cruise', place: 'Bateaux Parisiens', note: 'Book the sunset slot online for a cheaper fare.', category: 'activity', cost: 45, lat: 48.8597, lng: 2.2935 },
      { time: '21:30', title: 'Dinner at Bouillon Chartier', place: 'Bouillon Chartier', note: 'No reservations; the queue moves fast after 21:00.', category: 'food', cost: 30, lat: 48.8719, lng: 2.3446 }
    ] },
    { day: 2, title: 'Louvre to Montmartre', items: [
      { time: '09:00', title: 'Louvre Museum', place: 'Louvre Museum', note: 'Enter via Carrousel du Louvre to skip the pyramid line.', category: 'sight', cost: 22, lat: 48.8606, lng: 2.3376 },
      { time: '13:00', title: 'Lunch at Du Pain et des Idées', place: 'Du Pain et des Idées', note: 'Get the escargot pistache pastry; closed weekends.', category: 'food', cost: 15, lat: 48.8710, lng: 2.3630 },
      { time: '16:00', title: 'Sacré-Cœur and Montmartre', place: 'Sacré-Cœur', note: 'Walk up via Rue Foyatier stairs, skip the funicular queue.', category: 'sight', cost: 0, lat: 48.8867, lng: 2.3431 },
      { time: '20:00', title: 'Le Consulat', place: 'Le Consulat', note: 'Classic bistro, good onion soup.', category: 'food', cost: 40, lat: 48.8869, lng: 2.3397 },
      { time: '22:00', title: 'Hôtel du Petit Moulin', place: 'Hôtel du Petit Moulin', note: 'Second night.', category: 'stay', cost: 180, lat: 48.8625, lng: 2.3640 }
    ] }
  ]
};

const MOCK_TEXT = `Mock mode is on (no API key set), so here's a sample plan. Two days in Paris built around walkable neighbourhoods: Marais and a sunset Seine cruise on day one, Louvre and Montmartre on day two. Estimated total is about $512, leaving roughly $738 of your $1,250. Want me to add a Versailles day or swap the hotel for something cheaper?

<itinerary>
${JSON.stringify(MOCK_TRIP)}
</itinerary>`;

export async function streamMock(res, isClosed) {
  const chunks = MOCK_TEXT.match(/[\s\S]{1,40}/g);
  for (const c of chunks) {
    if (isClosed()) return;
    res.write(c);
    await new Promise(r => setTimeout(r, 15));
  }
  res.end();
}
