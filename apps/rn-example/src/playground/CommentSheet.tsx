import React, { memo, useCallback, useLayoutEffect, useMemo, useState } from 'react';
import { Animated, FlatList, Modal, StyleSheet, Text, View } from 'react-native';
import { COMMENT_POPULATE, COMMENT_SORT, ME, metrics } from '@sqlive/bench';
import type { CommentRow as Comment, Simulator, TaskRow as Task } from '@sqlive/bench';
import { useLiveQuery } from '@sqlive/bench/react';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button, colors, mono } from '../ui';
import { timeLabel, useRowRender } from './TaskList';

const COMMENT_PAGE = 30;

const CommentRow = memo(function CommentRow({ comment, mine }: { comment: Comment; mine: boolean }) {
  const { renders, backgroundColor } = useRowRender('comment', comment, 'rgba(255,243,176,0)');
  return (
    <Animated.View style={[s.msg, mine ? s.out : s.in, { backgroundColor }]}>
      <View style={[s.bubble, mine ? s.bubbleOut : s.bubbleIn]}>
        <Text style={s.body}>{comment.body}</Text>
        <Text style={s.meta}>
          {comment.author?.name ?? `#${comment.author_id}`} · {timeLabel(comment.created_at)} · r{renders}
        </Text>
      </View>
    </Animated.View>
  );
});

/**
 * The open task's thread: a live query whose limit grows as older comments are scrolled to. The
 * list is inverted, so the newest comment sits at the bottom and new ones arrive there.
 */
export function CommentSheet({
  sim,
  taskId,
  task,
  enabled,
  live,
  onClose,
}: {
  sim: Simulator;
  taskId?: number;
  task?: Task;
  enabled: boolean;
  live: { throttleMs: number; verify: boolean };
  onClose: () => void;
}) {
  const [pages, setPages] = useState(1);
  useLayoutEffect(() => setPages(1), [taskId]);
  const query = useMemo(
    () => ({ selector: { task_id: taskId ?? -1 }, sort: COMMENT_SORT, limit: COMMENT_PAGE * pages }),
    [taskId, pages]
  );
  const { docs, error, loading } = useLiveQuery<Comment>(sim.comments, query, {
    ...live,
    populate: COMMENT_POPULATE,
    enabled: taskId !== undefined && enabled,
    onEmit: () => metrics.emissions.comment++,
    onFirstResult: (ms) => {
      if (pages > 1) metrics.lastLoadMore.comment = { ms, limit: query.limit };
    },
  });
  const hasMore = !loading && docs.length >= query.limit;
  const loadOlder = useCallback(() => {
    if (hasMore) setPages((n) => n + 1);
  }, [hasMore]);

  const started = performance.now();
  useLayoutEffect(() => {
    metrics.renders.comment++;
    metrics.renderMs.comment.push(performance.now() - started);
  });

  return (
    <Modal visible={taskId !== undefined} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <SafeAreaView style={s.screen} edges={['bottom']}>
        <View style={s.header}>
          <View style={s.headerText}>
            <Text style={s.title} numberOfLines={1}>
              {task ? task.title : `#${taskId}`}
            </Text>
            <Text style={s.sub}>
              #{taskId} · {docs.length} comments (limit {query.limit}){task ? '' : ' · not in the current window'}
            </Text>
          </View>
          <Button label="Close" kind="plain" onPress={onClose} />
        </View>
        {!enabled && <Text style={s.note}>The comment list is not subscribed (see Controls).</Text>}
        {error && <Text style={s.error}>{error}</Text>}
        <FlatList
          inverted
          data={docs}
          keyExtractor={(c) => String(c.id)}
          renderItem={({ item }) => <CommentRow comment={item} mine={item.author_id === ME} />}
          onEndReached={loadOlder}
          onEndReachedThreshold={0.5}
          ListFooterComponent={
            docs.length ? (
              <Text style={s.note}>
                {loading ? 'Loading older comments…' : hasMore ? 'Scroll up for older comments' : 'Start of the thread'}
              </Text>
            ) : undefined
          }
          contentContainerStyle={s.list}
        />
        <View style={s.composer}>
          <Button
            label="Add a comment"
            onPress={() => taskId !== undefined && void sim.commentEvent(taskId)}
            style={s.grow}
          />
        </View>
      </SafeAreaView>
    </Modal>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.card,
  },
  headerText: { flex: 1 },
  title: { fontSize: 17, fontWeight: '700', color: colors.text },
  sub: { fontSize: 12, color: colors.muted, marginTop: 2 },
  note: { textAlign: 'center', color: colors.muted, fontSize: 12, padding: 10 },
  error: { color: colors.danger, padding: 10 },
  list: { padding: 12, gap: 6 },
  msg: { flexDirection: 'row', borderRadius: 12 },
  in: { justifyContent: 'flex-start' },
  out: { justifyContent: 'flex-end' },
  bubble: { maxWidth: '80%', borderRadius: 12, paddingHorizontal: 10, paddingVertical: 6 },
  bubbleIn: { backgroundColor: colors.card },
  bubbleOut: { backgroundColor: colors.accentSoft },
  body: { fontSize: 15, color: colors.text },
  meta: { fontSize: 11, color: colors.muted, marginTop: 2, fontFamily: mono },
  composer: {
    flexDirection: 'row',
    padding: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.card,
  },
  grow: { flex: 1 },
});
