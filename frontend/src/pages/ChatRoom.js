import { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useAuth } from '@/context/AuthContext';
import { toast } from 'sonner';
import { 
  Video, VideoOff, Mic, MicOff, PhoneOff, SkipForward, 
  Send, Flag, Settings, Sparkles, MessageSquare, Users,
  Loader2, Shield, Crown, Lock
} from 'lucide-react';

const WS_URL = process.env.REACT_APP_BACKEND_URL?.replace('https://', 'wss://').replace('http://', 'ws://');

export default function ChatRoom() {
  const navigate = useNavigate();
  const { user, token, isAuthenticated, createAnonymousSession, isAnonymous } = useAuth();
  
  // State
  const [status, setStatus] = useState('idle'); // idle, searching, connected
  const [chatType, setChatType] = useState('video'); // video, text
  const [messages, setMessages] = useState([]);
  const [inputMessage, setInputMessage] = useState('');
  const [partnerId, setPartnerId] = useState(null);
  const [sessionId, setSessionId] = useState(null);
  const [queueSize, setQueueSize] = useState(0);
  const [interests, setInterests] = useState([]);
  const [showReportModal, setShowReportModal] = useState(false);
  const [reportReason, setReportReason] = useState('');
  const [genderPreference, setGenderPreference] = useState('any'); // any, male, female
  
  // Video state
  const [localStream, setLocalStream] = useState(null);
  const [remoteStream, setRemoteStream] = useState(null);
  const [videoEnabled, setVideoEnabled] = useState(true);
  const [audioEnabled, setAudioEnabled] = useState(true);
  
  // Refs
  const wsRef = useRef(null);
  const peerConnectionRef = useRef(null);
  const localVideoRef = useRef(null);
  const remoteVideoRef = useRef(null);
  const messagesEndRef = useRef(null);

  // WebRTC Configuration - will be updated from server
  const [rtcConfig, setRtcConfig] = useState({
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
    ]
  });
  
  // Trial state
  const [isTrialActive, setIsTrialActive] = useState(false);
  const [trialEligible, setTrialEligible] = useState(false);
  
  // Check if user is premium
  const isPremium = user?.is_premium || false;

  // Initialize auth and check trial eligibility
  useEffect(() => {
    const init = async () => {
      if (!isAuthenticated) {
        await createAnonymousSession();
      } else if (!isAnonymous) {
        // Check trial eligibility for logged-in users
        try {
          const response = await fetch(`${process.env.REACT_APP_BACKEND_URL}/api/trial/status`, {
            headers: { 'Authorization': `Bearer ${token}` }
          });
          const data = await response.json();
          setTrialEligible(data.eligible);
        } catch (error) {
          console.error('Trial check error:', error);
        }
      }
    };
    init();
  }, [isAuthenticated, createAnonymousSession, isAnonymous, token]);

  // Initialize WebSocket
  useEffect(() => {
    if (!user || !token) return;

    const userId = isAnonymous ? user.session_id : user.id;
    const ws = new WebSocket(`${WS_URL}/ws/${userId}?token=${token}`);
    
    ws.onopen = () => {
      console.log('WebSocket connected');
    };
    
    ws.onmessage = async (event) => {
      const data = JSON.parse(event.data);
      
      switch (data.type) {
        case 'matched':
          setStatus('connected');
          setPartnerId(data.partner_id);
          setSessionId(data.session_id);
          setChatType(data.chat_type);
          toast.success('Connected! Say hello 👋');
          
          // Update ICE servers from server response
          if (data.ice_servers) {
            setRtcConfig({ iceServers: data.ice_servers });
          }
          
          // If video chat, create offer
          if (data.chat_type === 'video' && peerConnectionRef.current) {
            const offer = await peerConnectionRef.current.createOffer();
            await peerConnectionRef.current.setLocalDescription(offer);
            ws.send(JSON.stringify({
              type: 'offer',
              data: offer,
              partner_id: data.partner_id
            }));
          }
          break;
          
        case 'waiting':
          setQueueSize(data.queue_size);
          break;
          
        case 'offer':
          if (peerConnectionRef.current) {
            await peerConnectionRef.current.setRemoteDescription(new RTCSessionDescription(data.data));
            const answer = await peerConnectionRef.current.createAnswer();
            await peerConnectionRef.current.setLocalDescription(answer);
            ws.send(JSON.stringify({
              type: 'answer',
              data: answer,
              partner_id: data.from
            }));
          }
          break;
          
        case 'answer':
          if (peerConnectionRef.current) {
            await peerConnectionRef.current.setRemoteDescription(new RTCSessionDescription(data.data));
          }
          break;
          
        case 'ice-candidate':
          if (peerConnectionRef.current && data.data) {
            await peerConnectionRef.current.addIceCandidate(new RTCIceCandidate(data.data));
          }
          break;
          
        case 'chat_message':
          setMessages(prev => [...prev, {
            id: Date.now(),
            content: data.content,
            from: data.from,
            isOwn: false,
            isWarned: data.is_warned
          }]);
          break;
          
        case 'message_blocked':
          toast.error('Message blocked: ' + data.reason);
          break;
          
        case 'partner_disconnected':
          toast.info('Partner disconnected');
          handleDisconnect();
          break;
          
        case 'ready_to_match':
          setStatus('searching');
          break;
          
        default:
          console.log('Unknown message type:', data.type);
      }
    };
    
    ws.onerror = (error) => {
      console.error('WebSocket error:', error);
      toast.error('Connection error');
    };
    
    ws.onclose = () => {
      console.log('WebSocket closed');
    };
    
    wsRef.current = ws;
    
    return () => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
    };
  }, [user, token, isAnonymous]);

  // Initialize media and WebRTC
  const initializeMedia = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: chatType === 'video',
        audio: true
      });
      
      setLocalStream(stream);
      if (localVideoRef.current) {
        localVideoRef.current.srcObject = stream;
      }
      
      // Setup WebRTC
      const pc = new RTCPeerConnection(rtcConfig);
      
      stream.getTracks().forEach(track => {
        pc.addTrack(track, stream);
      });
      
      pc.ontrack = (event) => {
        setRemoteStream(event.streams[0]);
        if (remoteVideoRef.current) {
          remoteVideoRef.current.srcObject = event.streams[0];
        }
      };
      
      pc.onicecandidate = (event) => {
        if (event.candidate && wsRef.current?.readyState === WebSocket.OPEN && partnerId) {
          wsRef.current.send(JSON.stringify({
            type: 'ice-candidate',
            data: event.candidate,
            partner_id: partnerId
          }));
        }
      };
      
      peerConnectionRef.current = pc;
    } catch (error) {
      console.error('Media error:', error);
      toast.error('Failed to access camera/microphone');
      setChatType('text');
    }
  }, [chatType, partnerId]);

  // Auto-scroll messages
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (localStream) {
        localStream.getTracks().forEach(track => track.stop());
      }
      if (peerConnectionRef.current) {
        peerConnectionRef.current.close();
      }
    };
  }, [localStream]);

  // Start searching
  const startSearching = async () => {
    if (chatType === 'video') {
      await initializeMedia();
    }
    
    setStatus('searching');
    setMessages([]);
    
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        type: 'find_match',
        interests,
        prefer_video: chatType === 'video',
        use_trial: isTrialActive,
        gender_preference: isPremium && genderPreference !== 'any' ? genderPreference : null
      }));
    }
  };

  // Handle disconnect
  const handleDisconnect = () => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        type: 'disconnect',
        session_id: sessionId,
        partner_id: partnerId
      }));
    }
    
    setStatus('idle');
    setPartnerId(null);
    setSessionId(null);
    setMessages([]);
    
    if (remoteStream) {
      remoteStream.getTracks().forEach(track => track.stop());
      setRemoteStream(null);
    }
  };

  // Skip to next
  const handleSkip = () => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        type: 'skip',
        session_id: sessionId,
        partner_id: partnerId
      }));
    }
    
    setPartnerId(null);
    setSessionId(null);
    setMessages([]);
    
    if (remoteStream) {
      remoteStream.getTracks().forEach(track => track.stop());
      setRemoteStream(null);
    }
    
    // Re-search
    startSearching();
  };

  // Send message
  const sendMessage = () => {
    if (!inputMessage.trim() || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    
    wsRef.current.send(JSON.stringify({
      type: 'chat_message',
      session_id: sessionId,
      content: inputMessage,
      partner_id: partnerId
    }));
    
    setMessages(prev => [...prev, {
      id: Date.now(),
      content: inputMessage,
      isOwn: true
    }]);
    
    setInputMessage('');
  };

  // Toggle video/audio
  const toggleVideo = () => {
    if (localStream) {
      const videoTrack = localStream.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.enabled = !videoTrack.enabled;
        setVideoEnabled(videoTrack.enabled);
      }
    }
  };

  const toggleAudio = () => {
    if (localStream) {
      const audioTrack = localStream.getAudioTracks()[0];
      if (audioTrack) {
        audioTrack.enabled = !audioTrack.enabled;
        setAudioEnabled(audioTrack.enabled);
      }
    }
  };

  // Report user
  const handleReport = async () => {
    if (!reportReason.trim()) {
      toast.error('Please select a reason');
      return;
    }
    
    try {
      await fetch(`${process.env.REACT_APP_BACKEND_URL}/api/report`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({
          session_id: sessionId,
          reported_user_id: partnerId,
          reason: reportReason
        })
      });
      
      toast.success('Report submitted');
      setShowReportModal(false);
      setReportReason('');
      handleSkip();
    } catch (error) {
      toast.error('Failed to submit report');
    }
  };

  const availableInterests = [
    'Gaming', 'Music', 'Movies', 'Sports', 'Tech', 'Art', 
    'Travel', 'Food', 'Fitness', 'Books', 'Anime', 'Crypto'
  ];

  const toggleInterest = (interest) => {
    setInterests(prev => 
      prev.includes(interest)
        ? prev.filter(i => i !== interest)
        : [...prev, interest].slice(0, 5)
    );
  };

  // Activate premium trial
  const activateTrial = async () => {
    try {
      const response = await fetch(`${process.env.REACT_APP_BACKEND_URL}/api/trial/activate`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` }
      });
      const data = await response.json();
      if (response.ok) {
        setIsTrialActive(true);
        setTrialEligible(false);
        toast.success(data.message);
      } else {
        toast.error(data.detail || 'Failed to activate trial');
      }
    } catch (error) {
      toast.error('Failed to activate trial');
    }
  };

  return (
    <div className="min-h-screen bg-[#050505] flex flex-col">
      {/* Header */}
      <header className="glass px-6 py-4 flex items-center justify-between" data-testid="chat-header">
        <div className="flex items-center gap-4">
          <button onClick={() => navigate('/')} className="flex items-center gap-2 hover:opacity-80 transition-opacity">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-[#6366f1] to-[#4f46e5] flex items-center justify-center">
              <Sparkles className="w-4 h-4 text-white" />
            </div>
            <span className="font-bold font-['Syne']">TalkNow</span>
          </button>
          
          {status === 'connected' && (
            <Badge className="bg-[#22d3ee]/20 text-[#22d3ee] border-[#22d3ee]/30">
              <span className="status-indicator online mr-2" />
              Connected
            </Badge>
          )}
        </div>
        
        <div className="flex items-center gap-4">
          <Badge variant="outline" className="border-white/10">
            <Users className="w-3 h-3 mr-1" />
            {queueSize} online
          </Badge>
          
          <Button
            variant="ghost"
            size="icon"
            onClick={() => navigate('/settings')}
            className="rounded-full hover:bg-white/10"
            data-testid="settings-btn"
          >
            <Settings className="w-5 h-5" />
          </Button>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 p-4 md:p-6" data-testid="chat-main">
        {status === 'idle' && (
          <div className="h-full flex items-center justify-center">
            <div className="max-w-lg w-full space-y-8 text-center">
              <div className="space-y-4">
                <h2 className="text-3xl font-bold font-['Syne']">Ready to Connect?</h2>
                <p className="text-slate-400">Choose your chat mode and start meeting new people</p>
              </div>
              
              {/* Chat Type Selection */}
              <div className="flex gap-4 justify-center">
                <button
                  onClick={() => setChatType('video')}
                  className={`glass rounded-2xl p-6 flex-1 max-w-[200px] transition-all duration-300 ${
                    chatType === 'video' ? 'glow-primary border-[#6366f1]/50' : 'hover:bg-white/5'
                  }`}
                  data-testid="video-mode-btn"
                >
                  <Video className={`w-8 h-8 mx-auto mb-3 ${chatType === 'video' ? 'text-[#6366f1]' : 'text-slate-400'}`} />
                  <p className="font-medium">Video Chat</p>
                  <p className="text-xs text-slate-500 mt-1">Face to face</p>
                </button>
                
                <button
                  onClick={() => setChatType('text')}
                  className={`glass rounded-2xl p-6 flex-1 max-w-[200px] transition-all duration-300 ${
                    chatType === 'text' ? 'glow-primary border-[#6366f1]/50' : 'hover:bg-white/5'
                  }`}
                  data-testid="text-mode-btn"
                >
                  <MessageSquare className={`w-8 h-8 mx-auto mb-3 ${chatType === 'text' ? 'text-[#6366f1]' : 'text-slate-400'}`} />
                  <p className="font-medium">Text Chat</p>
                  <p className="text-xs text-slate-500 mt-1">Anonymous text</p>
                </button>
              </div>
              
              {/* Interests - FREE for everyone */}
              <div className="space-y-4">
                <p className="text-sm text-slate-400">Select up to 5 interests for better matching (free)</p>
                <div className="flex flex-wrap gap-2 justify-center">
                  {availableInterests.map(interest => (
                    <button
                      key={interest}
                      onClick={() => toggleInterest(interest)}
                      className={`interest-tag ${interests.includes(interest) ? 'selected' : ''}`}
                      data-testid={`interest-${interest.toLowerCase()}`}
                    >
                      {interest}
                    </button>
                  ))}
                </div>
              </div>
              
              {/* Gender Filter - PREMIUM ONLY */}
              <div className="space-y-4">
                <div className="flex items-center justify-center gap-2">
                  <p className="text-sm text-slate-400">Gender preference</p>
                  {!isPremium && (
                    <Badge className="bg-[#d946ef]/20 text-[#d946ef] border-[#d946ef]/30 text-xs">
                      <Crown className="w-3 h-3 mr-1" />
                      Premium
                    </Badge>
                  )}
                </div>
                
                <div className="flex gap-3 justify-center">
                  {['any', 'male', 'female'].map((gender) => (
                    <button
                      key={gender}
                      onClick={() => isPremium ? setGenderPreference(gender) : toast.error('Gender filter is a premium feature')}
                      disabled={!isPremium && gender !== 'any'}
                      className={`px-4 py-2 rounded-full text-sm font-medium transition-all duration-300 ${
                        genderPreference === gender
                          ? 'bg-[#6366f1] text-white'
                          : isPremium || gender === 'any'
                            ? 'bg-white/5 border border-white/10 hover:bg-white/10'
                            : 'bg-white/5 border border-white/10 opacity-50 cursor-not-allowed'
                      }`}
                      data-testid={`gender-${gender}`}
                    >
                      {!isPremium && gender !== 'any' && <Lock className="w-3 h-3 inline mr-1" />}
                      {gender.charAt(0).toUpperCase() + gender.slice(1)}
                    </button>
                  ))}
                </div>
                
                {!isPremium && (
                  <button 
                    onClick={() => navigate('/premium')}
                    className="text-xs text-[#d946ef] hover:underline"
                  >
                    Upgrade to unlock gender filter →
                  </button>
                )}
              </div>
              
              <Button
                onClick={startSearching}
                className="h-14 px-12 text-lg bg-gradient-to-r from-[#6366f1] to-[#4f46e5] hover:shadow-[0_0_30px_rgba(99,102,241,0.5)] rounded-full transition-shadow duration-300"
                data-testid="start-chat-btn"
              >
                Start Chat
              </Button>
              
              {/* Premium Trial CTA */}
              {trialEligible && !isAnonymous && (
                <div className="glass rounded-2xl p-4 mt-6 glow-accent">
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="font-semibold flex items-center gap-2">
                        <Crown className="w-4 h-4 text-[#d946ef]" />
                        Free HD Video Trial
                      </p>
                      <p className="text-sm text-slate-400">Try premium features for one chat</p>
                    </div>
                    <Button
                      onClick={activateTrial}
                      className="bg-gradient-to-r from-[#d946ef] to-[#9333ea] hover:opacity-90 rounded-full"
                      data-testid="activate-trial-btn"
                    >
                      Activate
                    </Button>
                  </div>
                </div>
              )}
              
              {isTrialActive && (
                <Badge className="bg-[#d946ef]/20 text-[#d946ef] border-[#d946ef]/30 mt-4">
                  <Crown className="w-3 h-3 mr-1" />
                  Trial Active - HD Video Enabled
                </Badge>
              )}
            </div>
          </div>
        )}

        {status === 'searching' && (
          <div className="h-full flex items-center justify-center">
            <div className="text-center space-y-6">
              <div className="w-24 h-24 mx-auto rounded-full bg-[#6366f1]/20 flex items-center justify-center matching-pulse">
                <Loader2 className="w-12 h-12 text-[#6366f1] animate-spin" />
              </div>
              <div>
                <h2 className="text-2xl font-bold font-['Syne'] mb-2">Finding someone...</h2>
                <p className="text-slate-400">This usually takes a few seconds</p>
              </div>
              <Button
                onClick={() => { setStatus('idle'); handleDisconnect(); }}
                variant="outline"
                className="border-white/20 hover:bg-white/10 rounded-full"
                data-testid="cancel-search-btn"
              >
                Cancel
              </Button>
            </div>
          </div>
        )}

        {status === 'connected' && (
          <div className="h-full grid lg:grid-cols-2 gap-4">
            {/* Video/User Area */}
            <div className="space-y-4">
              {chatType === 'video' ? (
                <>
                  {/* Remote Video */}
                  <div className="video-container aspect-video">
                    <video
                      ref={remoteVideoRef}
                      autoPlay
                      playsInline
                      className="w-full h-full object-cover"
                      data-testid="remote-video"
                    />
                    <div className="absolute bottom-4 left-4 z-10">
                      <Badge className="bg-black/60 backdrop-blur-sm">
                        <span className="status-indicator online mr-2" />
                        Stranger
                      </Badge>
                    </div>
                  </div>
                  
                  {/* Local Video (PiP) */}
                  <div className="video-container aspect-video h-32 w-48 absolute bottom-28 right-8">
                    <video
                      ref={localVideoRef}
                      autoPlay
                      playsInline
                      muted
                      className="w-full h-full object-cover"
                      data-testid="local-video"
                    />
                    <div className="absolute bottom-2 left-2 z-10">
                      <Badge className="bg-black/60 backdrop-blur-sm text-xs">You</Badge>
                    </div>
                  </div>
                </>
              ) : (
                <div className="glass rounded-2xl h-full flex items-center justify-center">
                  <div className="text-center space-y-4">
                    <div className="w-24 h-24 mx-auto rounded-full bg-gradient-to-br from-[#6366f1] to-[#22d3ee] flex items-center justify-center">
                      <MessageSquare className="w-12 h-12 text-white" />
                    </div>
                    <div>
                      <h3 className="text-xl font-semibold">Text Chat</h3>
                      <p className="text-slate-400">Chatting with a stranger</p>
                    </div>
                    <Badge className="bg-[#22d3ee]/20 text-[#22d3ee]">
                      <Shield className="w-3 h-3 mr-1" />
                      AI Moderated
                    </Badge>
                  </div>
                </div>
              )}
            </div>
            
            {/* Chat Area */}
            <div className="glass rounded-2xl flex flex-col h-[calc(100vh-200px)]">
              <div className="p-4 border-b border-white/10">
                <h3 className="font-semibold">Chat</h3>
              </div>
              
              <ScrollArea className="flex-1 p-4">
                <div className="space-y-4">
                  {messages.length === 0 && (
                    <p className="text-center text-slate-500 py-8">
                      Say hello! Start a conversation.
                    </p>
                  )}
                  
                  {messages.map(msg => (
                    <div
                      key={msg.id}
                      className={`message-bubble ${msg.isOwn ? 'sent' : 'received'}`}
                      data-testid={msg.isOwn ? 'sent-message' : 'received-message'}
                    >
                      {msg.content}
                      {msg.isWarned && (
                        <p className="text-xs text-yellow-400 mt-1">⚠️ Content flagged</p>
                      )}
                    </div>
                  ))}
                  <div ref={messagesEndRef} />
                </div>
              </ScrollArea>
              
              <div className="p-4 border-t border-white/10">
                <div className="flex gap-2">
                  <Input
                    value={inputMessage}
                    onChange={(e) => setInputMessage(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && sendMessage()}
                    placeholder="Type a message..."
                    className="h-12 bg-white/5 border-white/10 focus:border-[#6366f1]/50 rounded-full px-4"
                    data-testid="message-input"
                  />
                  <Button
                    onClick={sendMessage}
                    className="h-12 w-12 rounded-full bg-[#6366f1] hover:bg-[#4f46e5]"
                    data-testid="send-message-btn"
                  >
                    <Send className="w-5 h-5" />
                  </Button>
                </div>
              </div>
            </div>
          </div>
        )}
      </main>

      {/* Controls Bar */}
      {status === 'connected' && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50">
          <div className="controls-bar">
            {chatType === 'video' && (
              <>
                <Button
                  onClick={toggleVideo}
                  variant={videoEnabled ? "ghost" : "destructive"}
                  size="icon"
                  className={`rounded-full h-12 w-12 ${videoEnabled ? 'hover:bg-white/10' : ''}`}
                  data-testid="toggle-video-btn"
                >
                  {videoEnabled ? <Video className="w-5 h-5" /> : <VideoOff className="w-5 h-5" />}
                </Button>
                
                <Button
                  onClick={toggleAudio}
                  variant={audioEnabled ? "ghost" : "destructive"}
                  size="icon"
                  className={`rounded-full h-12 w-12 ${audioEnabled ? 'hover:bg-white/10' : ''}`}
                  data-testid="toggle-audio-btn"
                >
                  {audioEnabled ? <Mic className="w-5 h-5" /> : <MicOff className="w-5 h-5" />}
                </Button>
              </>
            )}
            
            <Button
              onClick={handleSkip}
              className="rounded-full h-12 px-6 bg-gradient-to-r from-[#d946ef] to-[#9333ea] hover:shadow-[0_0_20px_rgba(217,70,239,0.4)]"
              data-testid="skip-btn"
            >
              <SkipForward className="w-5 h-5 mr-2" />
              Next
            </Button>
            
            <Button
              onClick={() => setShowReportModal(true)}
              variant="ghost"
              size="icon"
              className="rounded-full h-12 w-12 hover:bg-red-500/20 hover:text-red-500"
              data-testid="report-btn"
            >
              <Flag className="w-5 h-5" />
            </Button>
            
            <Button
              onClick={handleDisconnect}
              variant="destructive"
              size="icon"
              className="rounded-full h-12 w-12"
              data-testid="disconnect-btn"
            >
              <PhoneOff className="w-5 h-5" />
            </Button>
          </div>
        </div>
      )}

      {/* Report Modal */}
      <Dialog open={showReportModal} onOpenChange={setShowReportModal}>
        <DialogContent className="glass border-white/10">
          <DialogHeader>
            <DialogTitle className="font-['Syne']">Report User</DialogTitle>
          </DialogHeader>
          
          <div className="space-y-4 mt-4">
            <p className="text-sm text-slate-400">Why are you reporting this user?</p>
            
            {['Inappropriate content', 'Harassment', 'Spam', 'Underage user', 'Other'].map(reason => (
              <button
                key={reason}
                onClick={() => setReportReason(reason)}
                className={`w-full p-3 rounded-lg text-left transition-colors ${
                  reportReason === reason
                    ? 'bg-red-500/20 border border-red-500/50 text-red-400'
                    : 'bg-white/5 border border-white/10 hover:bg-white/10'
                }`}
                data-testid={`report-reason-${reason.toLowerCase().replace(/\s/g, '-')}`}
              >
                {reason}
              </button>
            ))}
            
            <Button
              onClick={handleReport}
              className="w-full bg-red-500 hover:bg-red-600 rounded-full"
              data-testid="submit-report-btn"
            >
              Submit Report
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
