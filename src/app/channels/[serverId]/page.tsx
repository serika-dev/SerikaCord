"use client";

import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { useServer } from "@/contexts/ServerContext";
import { pickInitialChannel } from "@/lib/chat/lastChannel";
import { ChatArea } from "@/components/chat/ChatArea";
import { MemberSidebar } from "@/components/chat/MemberSidebar";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useGT } from "gt-next";
import { Loader } from "@/components/ui/Loader";

export default function ServerPage() {
  const params = useParams();
  const router = useRouter();
  const gt = useGT();
  const { servers, setCurrentServer, channels, setCurrentChannel, isLoading, currentServer } = useServer();
  const [showMembers, setShowMembers] = useState(true);
  const isMobile = useIsMobile();

  const serverId = params.serverId as string;
  const channelId = params.channelId as string;

  // Set current server when servers are loaded
  useEffect(() => {
    if (!isLoading && servers.length > 0) {
      const server = servers.find((s) => s.id === serverId);
      if (server) {
        setCurrentServer(server);
      } else {
        router.push("/channels/me");
      }
    }
  }, [serverId, servers, isLoading, setCurrentServer, router]);

  // Auto-select channel when channels load
  useEffect(() => {
    if (currentServer && currentServer.id === serverId && channels.length > 0 && !channelId) {
      const { channel: target } = pickInitialChannel(serverId, channels);
      if (target && target.id) {
        setCurrentChannel(target);
        // replace, not push: this page is a transient redirector — leaving it
        // in history makes Back bounce through the "Loading channels…" flash.
        router.replace(`/channels/${serverId}/${target.id}`);
      }
    }
  }, [channels, channelId, serverId, router, setCurrentChannel, currentServer]);

  // (Last-visited channel is persisted from the [channelId] page, where the
  // channelId param is actually populated.)

  // Show loading state while waiting for redirect
  if (currentServer && channels.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center bg-[var(--bg-app)] text-[var(--text-secondary)]">
        <Loader size={32} className="mb-4" />
        <p>{gt("Loading channels...")}</p>
      </div>
    );
  }

  return (
    <>
      <ChatArea onToggleMembers={() => setShowMembers(!showMembers)} showMembers={showMembers} />
      {showMembers && !isMobile && <MemberSidebar />}
    </>
  );
}
