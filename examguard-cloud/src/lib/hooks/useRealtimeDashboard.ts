import { useEffect, useState, useCallback, useRef } from 'react';
import { createClient } from '@/lib/supabase/client';
import type { Database } from '@/lib/supabase/types';

type SessionRow = Database['public']['Tables']['sessions']['Row'];
type ActivityEventRow = Database['public']['Tables']['activity_events']['Row'];

const supabase = createClient();

export function useRealtimeDashboard(selectedFormId: string | null) {
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [events, setEvents] = useState<ActivityEventRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const sessionIdsRef = useRef<Set<string>>(new Set());

  const fetchInitialData = useCallback(async () => {
    try {
      // 1. Fetch sessions
      let sessionQuery = supabase
        .from('sessions')
        .select('*')
        .order('last_seen', { ascending: false });
        
      if (selectedFormId) {
        sessionQuery = sessionQuery.eq('form_id', selectedFormId);
      }
      
      const { data: sessionDataRaw, error: sessionError } = await sessionQuery;
      if (sessionError) throw sessionError;
      
      const sessionData = (sessionDataRaw || []) as SessionRow[];
      sessionIdsRef.current = new Set(sessionData.map(s => s.id));
      setSessions(sessionData);

      // 2. Fetch recent events for these sessions
      if (selectedFormId && sessionData.length === 0) {
        setEvents([]);
        return;
      }

      let eventQuery = supabase
        .from('activity_events')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(100);
        
      if (selectedFormId && sessionData.length > 0) {
        const sessionIds = sessionData.map(s => s.id);
        eventQuery = eventQuery.in('session_id', sessionIds);
      }

      const { data: eventDataRaw, error: eventError } = await eventQuery;
      if (eventError) throw eventError;

      setEvents((eventDataRaw || []) as ActivityEventRow[]);
    } catch (err: any) {
      console.error('Error fetching dashboard data:', err);
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [selectedFormId]);

  useEffect(() => {
    fetchInitialData();

    // Setup Realtime Subscriptions
    const sessionSub = supabase
      .channel('sessions-channel')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'sessions' },
        (payload) => {
          if (selectedFormId && (payload.new as SessionRow)?.form_id !== selectedFormId && (payload.old as SessionRow)?.form_id !== selectedFormId) {
            return; // Ignore updates for other forms if filtered
          }

          if (payload.eventType === 'INSERT') {
            const newRow = payload.new as SessionRow;
            sessionIdsRef.current.add(newRow.id);
            setSessions((prev) => [newRow, ...prev]);
          } else if (payload.eventType === 'UPDATE') {
            setSessions((prev) => prev.map((s) => s.id === payload.new.id ? (payload.new as SessionRow) : s));
          } else if (payload.eventType === 'DELETE') {
            sessionIdsRef.current.delete(payload.old.id);
            setSessions((prev) => prev.filter((s) => s.id !== payload.old.id));
          }
        }
      )
      .subscribe();

    const eventSub = supabase
      .channel('events-channel')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'activity_events' },
        (payload) => {
          const newEvent = payload.new as ActivityEventRow;
          const isRelevant = !selectedFormId || sessionIdsRef.current.has(newEvent.session_id);
          if (isRelevant) {
            setEvents((prev) => {
              if (prev.some(e => e.id === newEvent.id)) return prev;
              return [newEvent, ...prev].slice(0, 100);
            });
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(sessionSub);
      supabase.removeChannel(eventSub);
    };
  }, [fetchInitialData, selectedFormId]);

  // Aggregate Metrics
  const metrics = {
    active: sessions.filter(s => s.status === 'ACTIVE').length,
    completed: sessions.filter(s => s.status === 'COMPLETED').length,
    terminated: sessions.filter(s => s.status === 'TERMINATED').length,
    alerts: sessions.filter(s => s.score < 60 && s.status === 'ACTIVE').length,
  };

  return {
    sessions,
    events,
    metrics,
    loading,
    error,
    refresh: fetchInitialData
  };
}
