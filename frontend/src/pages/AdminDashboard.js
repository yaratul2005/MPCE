import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useAuth } from '@/context/AuthContext';
import { toast } from 'sonner';
import { 
  Users, DollarSign, Shield, AlertTriangle, Activity,
  ArrowLeft, Sparkles, CheckCircle, XCircle, Eye,
  TrendingUp, MessageSquare, Video, Crown
} from 'lucide-react';

const API = process.env.REACT_APP_BACKEND_URL;

export default function AdminDashboard() {
  const navigate = useNavigate();
  const { token } = useAuth();
  
  const [stats, setStats] = useState(null);
  const [reports, setReports] = useState([]);
  const [moderationLogs, setModerationLogs] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetchData();
    
    // Refresh every 30 seconds
    const interval = setInterval(fetchData, 30000);
    return () => clearInterval(interval);
  }, []);

  const fetchData = async () => {
    try {
      const [statsRes, reportsRes, logsRes] = await Promise.all([
        fetch(`${API}/api/admin/stats`, {
          headers: { 'Authorization': `Bearer ${token}` }
        }),
        fetch(`${API}/api/admin/reports?status=pending`, {
          headers: { 'Authorization': `Bearer ${token}` }
        }),
        fetch(`${API}/api/admin/moderation-logs?limit=50`, {
          headers: { 'Authorization': `Bearer ${token}` }
        })
      ]);

      if (statsRes.ok) setStats(await statsRes.json());
      if (reportsRes.ok) setReports(await reportsRes.json());
      if (logsRes.ok) setModerationLogs(await logsRes.json());
    } catch (error) {
      console.error('Failed to fetch admin data:', error);
    } finally {
      setLoading(false);
    }
  };

  const handleResolveReport = async (reportId, action) => {
    try {
      await fetch(`${API}/api/admin/reports/${reportId}/resolve?action=${action}`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` }
      });
      
      toast.success(`Report ${action === 'dismiss' ? 'dismissed' : action === 'ban' ? 'user banned' : 'warning sent'}`);
      fetchData();
    } catch (error) {
      toast.error('Failed to resolve report');
    }
  };

  const statCards = [
    { label: 'Total Users', value: stats?.total_users || 0, icon: Users, color: 'from-[#6366f1] to-[#4f46e5]' },
    { label: 'Premium Users', value: stats?.premium_users || 0, icon: Crown, color: 'from-[#d946ef] to-[#9333ea]' },
    { label: 'Online Now', value: stats?.online_now || 0, icon: Activity, color: 'from-[#22d3ee] to-[#0891b2]' },
    { label: 'Queue Size', value: stats?.active_queue || 0, icon: Users, color: 'from-[#f59e0b] to-[#d97706]' },
    { label: 'Revenue', value: `$${(stats?.total_revenue || 0).toFixed(2)}`, icon: DollarSign, color: 'from-[#10b981] to-[#059669]' },
    { label: 'Pending Reports', value: stats?.pending_reports || 0, icon: AlertTriangle, color: 'from-[#ef4444] to-[#dc2626]' },
    { label: 'Total Sessions', value: stats?.total_sessions || 0, icon: Video, color: 'from-[#8b5cf6] to-[#7c3aed]' },
    { label: 'Flagged Content', value: stats?.flagged_content || 0, icon: Shield, color: 'from-[#f97316] to-[#ea580c]' },
  ];

  if (loading) {
    return (
      <div className="min-h-screen bg-[#050505] flex items-center justify-center">
        <div className="text-center space-y-4">
          <div className="w-16 h-16 mx-auto rounded-full bg-[#6366f1]/20 flex items-center justify-center animate-pulse">
            <Activity className="w-8 h-8 text-[#6366f1]" />
          </div>
          <p className="text-slate-400">Loading dashboard...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#050505]">
      {/* Header */}
      <header className="glass px-6 py-4 sticky top-0 z-50">
        <div className="max-w-7xl mx-auto flex items-center justify-between">
          <button 
            onClick={() => navigate('/')} 
            className="flex items-center gap-2 text-slate-400 hover:text-white transition-colors"
            data-testid="back-btn"
          >
            <ArrowLeft className="w-5 h-5" />
            Back
          </button>
          
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-[#6366f1] to-[#4f46e5] flex items-center justify-center">
              <Sparkles className="w-4 h-4 text-white" />
            </div>
            <span className="font-bold font-['Syne']">Admin Dashboard</span>
          </div>
          
          <Badge className="bg-green-500/20 text-green-400 border-green-500/30">
            <span className="status-indicator online mr-2" />
            Live
          </Badge>
        </div>
      </header>

      {/* Main Content */}
      <main className="max-w-7xl mx-auto px-6 py-8 space-y-8">
        {/* Stats Grid */}
        <section>
          <h2 className="text-xl font-bold font-['Syne'] mb-6">Platform Overview</h2>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {statCards.map((stat, i) => (
              <div
                key={i}
                className="stat-card"
                data-testid={`stat-${stat.label.toLowerCase().replace(/\s/g, '-')}`}
              >
                <div className={`w-10 h-10 rounded-xl bg-gradient-to-r ${stat.color} flex items-center justify-center mb-4`}>
                  <stat.icon className="w-5 h-5 text-white" />
                </div>
                <p className="text-sm text-slate-400">{stat.label}</p>
                <p className="text-2xl font-bold mt-1">{stat.value}</p>
              </div>
            ))}
          </div>
        </section>

        {/* Tabs */}
        <Tabs defaultValue="reports" className="space-y-6">
          <TabsList className="glass bg-black/40 p-1 rounded-full">
            <TabsTrigger 
              value="reports" 
              className="rounded-full data-[state=active]:bg-[#6366f1] data-[state=active]:text-white"
            >
              <AlertTriangle className="w-4 h-4 mr-2" />
              Reports ({reports.length})
            </TabsTrigger>
            <TabsTrigger 
              value="moderation"
              className="rounded-full data-[state=active]:bg-[#6366f1] data-[state=active]:text-white"
            >
              <Shield className="w-4 h-4 mr-2" />
              AI Moderation
            </TabsTrigger>
          </TabsList>

          {/* Reports Tab */}
          <TabsContent value="reports">
            <div className="glass rounded-2xl overflow-hidden">
              <div className="p-4 border-b border-white/10">
                <h3 className="font-semibold">Pending Reports</h3>
              </div>
              
              <ScrollArea className="h-[400px]">
                {reports.length === 0 ? (
                  <div className="p-8 text-center">
                    <CheckCircle className="w-12 h-12 text-green-500 mx-auto mb-4" />
                    <p className="text-slate-400">No pending reports</p>
                  </div>
                ) : (
                  <div className="divide-y divide-white/5">
                    {reports.map((report) => (
                      <div key={report.id} className="p-4 hover:bg-white/5 transition-colors">
                        <div className="flex items-start justify-between">
                          <div className="space-y-1">
                            <div className="flex items-center gap-2">
                              <Badge variant="outline" className="border-red-500/30 text-red-400">
                                {report.reason}
                              </Badge>
                              <span className="text-xs text-slate-500">
                                {new Date(report.created_at).toLocaleString()}
                              </span>
                            </div>
                            {report.description && (
                              <p className="text-sm text-slate-400">{report.description}</p>
                            )}
                            <p className="text-xs text-slate-500">
                              Reporter: {report.reporter_id?.slice(0, 8)}... | 
                              Reported: {report.reported_user_id?.slice(0, 8)}...
                            </p>
                          </div>
                          
                          <div className="flex gap-2">
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => handleResolveReport(report.id, 'dismiss')}
                              className="text-slate-400 hover:text-white"
                              data-testid={`dismiss-${report.id}`}
                            >
                              Dismiss
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => handleResolveReport(report.id, 'warn')}
                              className="text-yellow-400 hover:text-yellow-300"
                              data-testid={`warn-${report.id}`}
                            >
                              Warn
                            </Button>
                            <Button
                              size="sm"
                              variant="destructive"
                              onClick={() => handleResolveReport(report.id, 'ban')}
                              className="bg-red-500/20 text-red-400 hover:bg-red-500/30"
                              data-testid={`ban-${report.id}`}
                            >
                              Ban
                            </Button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </ScrollArea>
            </div>
          </TabsContent>

          {/* Moderation Tab */}
          <TabsContent value="moderation">
            <div className="glass rounded-2xl overflow-hidden">
              <div className="p-4 border-b border-white/10">
                <h3 className="font-semibold">AI Moderation Logs</h3>
                <p className="text-sm text-slate-400">Recent content flagged by AI</p>
              </div>
              
              <ScrollArea className="h-[400px]">
                {moderationLogs.length === 0 ? (
                  <div className="p-8 text-center">
                    <Shield className="w-12 h-12 text-[#6366f1] mx-auto mb-4" />
                    <p className="text-slate-400">No moderation logs yet</p>
                  </div>
                ) : (
                  <div className="divide-y divide-white/5">
                    {moderationLogs.map((log) => (
                      <div key={log.id} className="p-4 hover:bg-white/5 transition-colors">
                        <div className="flex items-start justify-between">
                          <div className="space-y-2 flex-1">
                            <div className="flex items-center gap-2">
                              {log.result?.is_safe ? (
                                <Badge className="bg-green-500/20 text-green-400">Safe</Badge>
                              ) : (
                                <Badge className="bg-red-500/20 text-red-400">Flagged</Badge>
                              )}
                              <span className="text-sm text-slate-400">
                                Confidence: {((log.result?.confidence || 0) * 100).toFixed(0)}%
                              </span>
                            </div>
                            
                            <p className="text-sm text-slate-300 bg-white/5 rounded-lg p-2">
                              "{log.content_preview}..."
                            </p>
                            
                            <div className="flex gap-4 text-xs text-slate-500">
                              {log.result?.categories && Object.entries(log.result.categories).map(([key, value]) => (
                                <span key={key}>
                                  {key}: {(value * 100).toFixed(0)}%
                                </span>
                              ))}
                            </div>
                            
                            <p className="text-xs text-slate-500">
                              {new Date(log.created_at).toLocaleString()}
                            </p>
                          </div>
                          
                          <Badge 
                            variant="outline" 
                            className={
                              log.result?.action === 'block' ? 'border-red-500/30 text-red-400' :
                              log.result?.action === 'warn' ? 'border-yellow-500/30 text-yellow-400' :
                              'border-green-500/30 text-green-400'
                            }
                          >
                            {log.result?.action || 'allow'}
                          </Badge>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </ScrollArea>
            </div>
          </TabsContent>
        </Tabs>

        {/* Quick Actions */}
        <section className="glass rounded-2xl p-6">
          <h3 className="font-semibold mb-4">Quick Actions</h3>
          <div className="flex flex-wrap gap-4">
            <Button 
              variant="outline" 
              className="border-white/10 hover:bg-white/10 rounded-full"
              onClick={fetchData}
            >
              <Activity className="w-4 h-4 mr-2" />
              Refresh Data
            </Button>
            <Button 
              variant="outline" 
              className="border-white/10 hover:bg-white/10 rounded-full"
            >
              <Eye className="w-4 h-4 mr-2" />
              View All Users
            </Button>
            <Button 
              variant="outline" 
              className="border-white/10 hover:bg-white/10 rounded-full"
            >
              <TrendingUp className="w-4 h-4 mr-2" />
              Analytics
            </Button>
          </div>
        </section>
      </main>
    </div>
  );
}
